import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,symlink,rm} from 'node:fs/promises';
import {collectCodeChunks,redactSensitiveText} from '../server/lib/retrieval.js';
import {createPdfReport} from '../server/lib/pdf-report.js';
import {analyzeProject} from '../server/lib/analyze.js';

test('semantic chunks exclude environment files, private keys and symbolic links', async()=>{
 const root=await mkdtemp('/tmp/coderevive-index-test-');
 try {
  await writeFile(root+'/safe.ts','export const answer = 42;');
  await writeFile(root+'/.env','TOKEN=secret-sentinel');
  await writeFile(root+'/key.ts','-----BEGIN PRIVATE KEY-----\nkey-sentinel\n-----END PRIVATE KEY-----');
  await symlink(root+'/.env',root+'/linked.ts');
  const chunks=await collectCodeChunks(root);
  assert.deepEqual(chunks.map(c=>c.file),['safe.ts']);
  assert.ok(!redactSensitiveText('before\n-----BEGIN PRIVATE KEY-----\nkey-sentinel\n-----END PRIVATE KEY-----\nafter').includes('key-sentinel'));
 } finally {await rm(root,{recursive:true,force:true});}
});

test('PDF reports paginate long engineering evidence and terminate correctly', async()=>{
 const root=await mkdtemp('/tmp/coderevive-pdf-test-');
 try {
  await writeFile(root+'/index.ts','export const value=1;');
  const manifest=await analyzeProject(root,1);
  const pdf=await createPdfReport({projectId:'test',source:'archive',status:'static_analysis_complete',importedAt:new Date().toISOString(),originalPreserved:true,manifest},Array.from({length:50},()=>({file:'index.ts',status:'proposed',explanation:'Review needed. '.repeat(20)})));
  assert.equal(pdf.subarray(0,5).toString(),'%PDF-');
  assert.ok(pdf.subarray(-30).toString().includes('%%EOF'));
  assert.ok((pdf.toString('latin1').match(/\/Type \/Page\b/g)||[]).length>1);
 } finally {await rm(root,{recursive:true,force:true});}
});
