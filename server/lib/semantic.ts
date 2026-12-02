import { createHash } from 'node:crypto';
import pg from 'pg';
import { collectCodeChunks, redactSensitiveText, retrieveFindingContext } from './retrieval.js';
let pool: pg.Pool | undefined;
let initialized: Promise<void> | undefined;
function database() {
  if (!process.env.VECTOR_DATABASE_URL) throw new Error('Semantic database is not configured.');
  return pool ??= new pg.Pool({ connectionString: process.env.VECTOR_DATABASE_URL, max: 3, connectionTimeoutMillis: 3000, idleTimeoutMillis: 1000 });
}
async function initialize() {
  initialized ??= (async () => {
    await database().query('CREATE EXTENSION IF NOT EXISTS vector');
    await database().query(`CREATE TABLE IF NOT EXISTS code_chunks (
      owner_id text NOT NULL, project_id text NOT NULL, snapshot text NOT NULL,
      file text NOT NULL, start_line integer NOT NULL, snippet text NOT NULL,
      embedding vector NOT NULL, PRIMARY KEY(owner_id,project_id,snapshot,file,start_line))`);
  })().catch(error => { initialized = undefined; throw error; });
  await initialized;
}
async function embed(input: string[]) {
  const base = new URL(process.env.AI_BASE_URL || 'http://127.0.0.1:11434');
  if (base.protocol !== 'http:' || !['localhost','127.0.0.1','[::1]'].includes(base.hostname) || base.username || base.password) throw new Error('Embeddings require local Ollama.');
  const response = await fetch(new URL('/api/embed', base), { method:'POST', headers:{'content-type':'application/json'}, signal:AbortSignal.timeout(60_000), body:JSON.stringify({ model:process.env.EMBEDDING_MODEL, input, truncate:false }) });
  if (!response.ok) throw new Error('Local embedding request failed.');
  const result = await response.json() as { embeddings?: number[][] };
  if (!result.embeddings || result.embeddings.length !== input.length || result.embeddings.some(v => !v.length || v.some(n => !Number.isFinite(n)))) throw new Error('Invalid embedding response.');
  return result.embeddings;
}
const vector = (values: number[]) => JSON.stringify(values);
export async function semanticContext(root: string, ownerId: string, projectId: string, finding: {file:string;line:number;description:string;evidence:string}) {
  const fallback = await retrieveFindingContext(root, finding);
  if (!process.env.VECTOR_DATABASE_URL || !process.env.EMBEDDING_MODEL) return { context:fallback, retrieval:{mode:'keyword', reason:'Semantic retrieval is not configured.'} };
  try {
    await initialize();
    const chunks = await collectCodeChunks(root);
    if (!chunks.length) return { context:fallback, retrieval:{mode:'keyword', reason:'No indexable source chunks.'} };
    const snapshot = createHash('sha256').update(JSON.stringify([process.env.EMBEDDING_MODEL,chunks])).digest('hex');
    const exists = await database().query('SELECT 1 FROM code_chunks WHERE owner_id=$1 AND project_id=$2 AND snapshot=$3 LIMIT 1',[ownerId,projectId,snapshot]);
    if (!exists.rowCount) {
      const vectors: number[][]=[];
      for (let offset=0;offset<chunks.length;offset+=16) vectors.push(...await embed(chunks.slice(offset,offset+16).map(c=>`search_document: ${c.file}\n${c.snippet}`)));
      const client=await database().connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[ownerId+projectId]);
        await client.query('DELETE FROM code_chunks WHERE owner_id=$1 AND project_id=$2',[ownerId,projectId]);
        for(let i=0;i<chunks.length;i++) { const c=chunks[i]; await client.query('INSERT INTO code_chunks VALUES ($1,$2,$3,$4,$5,$6,$7::vector)',[ownerId,projectId,snapshot,c.file,c.startLine,c.snippet,vector(vectors[i])]); }
        await client.query('COMMIT');
      } catch(error) { await client.query('ROLLBACK'); throw error; } finally {client.release();}
    }
    const [query]=await embed([`search_query: ${redactSensitiveText(finding.description+' '+finding.evidence).slice(0,2400)}`]);
    const result=await database().query('SELECT file,start_line AS "startLine",snippet FROM code_chunks WHERE owner_id=$1 AND project_id=$2 AND snapshot=$3 ORDER BY embedding <=> $4::vector LIMIT 4',[ownerId,projectId,snapshot,vector(query)]);
    const combined=[...fallback.filter(c=>c.file===finding.file).slice(0,1),...result.rows].filter((item,index,all)=>all.findIndex(other=>other.file===item.file && other.startLine===item.startLine)===index);
    let budget=7000;
    const context=combined.map(c=>{ const snippet=String(c.snippet).slice(0,Math.max(0,budget)); budget-=snippet.length; return {file:String(c.file),startLine:Number(c.startLine),snippet}; }).filter(c=>c.snippet);
    return {context,retrieval:{mode:'semantic',indexedChunks:chunks.length,model:process.env.EMBEDDING_MODEL}};
  } catch { return {context:fallback,retrieval:{mode:'keyword',reason:'Local semantic retrieval is unavailable; keyword context was used.'}}; }
}
export async function deleteSemanticData(ownerId:string,projectId?:string) {
  if(!process.env.VECTOR_DATABASE_URL) return;
  await initialize();
  await database().query(`DELETE FROM code_chunks WHERE owner_id=$1${projectId ? ' AND project_id=$2' : ''}`,projectId?[ownerId,projectId]:[ownerId]);
}
export async function closeSemanticStore() { await pool?.end(); pool=undefined; initialized=undefined; }
