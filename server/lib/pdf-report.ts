import PDFDocument from 'pdfkit';
import { fileURLToPath } from 'node:url';
import { createEngineeringReport, type ReportProject } from './report.js';
import { redactSensitiveText } from './retrieval.js';

export function createPdfReport(project: ReportProject, repairs: Parameters<typeof createEngineeringReport>[1] = []): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 48, bufferPages: true, info: { Title: 'CodeRevive engineering report', Author: 'CodeRevive AI' } });
    doc.registerFont('Report', fileURLToPath(new URL('../assets/DejaVuSans.ttf', import.meta.url)));
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    const report = redactSensitiveText(createEngineeringReport(project, repairs));
    for (const raw of report.split('\n')) {
      const heading = raw.startsWith('#');
      const text = raw.replace(/^#+\s*/, '').replace(/\*\*/g, '');
      if (!text.trim()) { doc.moveDown(0.35); continue; }
      if (heading && doc.y > doc.page.height - 130) doc.addPage();
      doc.font('Report').fontSize(raw.startsWith('# ') ? 22 : heading ? 14 : 10).fillColor(heading ? '#243454' : '#253040').text(text, { lineGap: 3 });
    }
    const pages = doc.bufferedPageRange();
    for (let index = 0; index < pages.count; index++) {
      doc.switchToPage(index);
      doc.font('Report').fontSize(8).fillColor('#617087').text(`CodeRevive AI  |  ${index + 1} / ${pages.count}`, 48, doc.page.height - 35, { lineBreak: false });
    }
    doc.end();
  });
}
