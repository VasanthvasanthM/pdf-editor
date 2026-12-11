/**
 * Programmatic landing pages: one per job, per locale.
 *
 * Each topic is a real job someone searches for, and each page describes what
 * the tool actually does to the file for that job rather than repeating one
 * paragraph with the keyword swapped.
 *
 * ## Why these slugs and not "pdf editor"
 *
 * "PDF editor" is one of the most contested query families on the web —
 * iLovePDF, Smallpdf, Sejda, PDF24, Adobe and Canva all rank, all with budgets
 * this has none of. The head term is not winnable and chasing it wastes the
 * build. What is winnable is the long tail where the intent is specific and
 * the no-upload angle is a real argument: a contract, a bank statement, a
 * signed form.
 *
 * The `kind` field decides which tool the page opens into, and `troubleshoot`
 * marks the pages that answer a question rather than offering a tool — the
 * "why can't I edit this" family, which the explain-why panel lets this site
 * answer better than anything currently ranking for it.
 */

import { LOCALES } from './site.config.js';

export const TOPICS = [
  // Job 1 — sign. The highest-intent cluster, and the one built first.
  { id: 'sign-pdf', kind: 'sign', titleKey: 'topic.signPdf', lowerKey: 'topic.signPdfLower', thing: 'sign-pdf' },
  { id: 'signature-to-pdf', kind: 'sign', titleKey: 'topic.signatureToPdf', lowerKey: 'topic.signatureToPdfLower', thing: 'add-signature-to-pdf' },
  { id: 'draw-signature', kind: 'sign', titleKey: 'topic.drawSignature', lowerKey: 'topic.drawSignatureLower', thing: 'draw-signature-on-pdf' },

  // Job 2 — fill. The biggest blocked audience.
  { id: 'fill-pdf-form', kind: 'fill', titleKey: 'topic.fillForm', lowerKey: 'topic.fillFormLower', thing: 'fill-pdf-form' },
  { id: 'fill-scanned-form', kind: 'fill', titleKey: 'topic.fillScanned', lowerKey: 'topic.fillScannedLower', thing: 'fill-scanned-pdf-form' },
  { id: 'fill-non-fillable', kind: 'fill', titleKey: 'topic.fillNonFillable', lowerKey: 'topic.fillNonFillableLower', thing: 'fill-non-fillable-pdf' },

  // Job 3 — change a number or fix a typo.
  { id: 'add-text-to-pdf', kind: 'text', titleKey: 'topic.addText', lowerKey: 'topic.addTextLower', thing: 'add-text-to-pdf' },
  { id: 'edit-pdf-text', kind: 'text', titleKey: 'topic.editText', lowerKey: 'topic.editTextLower', thing: 'edit-pdf-text' },
  { id: 'whiteout-pdf', kind: 'text', titleKey: 'topic.whiteout', lowerKey: 'topic.whiteoutLower', thing: 'white-out-text-in-pdf' },

  // The trust angle, which is the whole positioning.
  { id: 'offline-pdf-editor', kind: 'sign', titleKey: 'topic.offline', lowerKey: 'topic.offlineLower', thing: 'offline-pdf-editor' },
  { id: 'private-pdf-editor', kind: 'sign', titleKey: 'topic.private', lowerKey: 'topic.privateLower', thing: 'pdf-editor-no-upload' },

  // Job 4 — the document-wide tools. Each of these is a head term in its own
  // right rather than a long-tail phrase, which is a change of footing: the
  // no-upload argument is weaker here, because a page count or a watermark is
  // not sensitive the way a signed contract is. What carries them instead is
  // the absence of caps — the competitors meter these by the file, and this
  // does not meter at all.
  { id: 'pdf-to-jpg', kind: 'image', titleKey: 'topic.pdfToJpg', lowerKey: 'topic.pdfToJpgLower', thing: 'pdf-to-jpg' },
  { id: 'split-pdf', kind: 'split', titleKey: 'topic.splitPdf', lowerKey: 'topic.splitPdfLower', thing: 'split-pdf' },
  { id: 'crop-pdf', kind: 'crop', titleKey: 'topic.cropPdf', lowerKey: 'topic.cropPdfLower', thing: 'crop-pdf' },
  { id: 'page-numbers', kind: 'number', titleKey: 'topic.pageNumbers', lowerKey: 'topic.pageNumbersLower', thing: 'add-page-numbers-to-pdf' },
  { id: 'watermark-pdf', kind: 'watermark', titleKey: 'topic.watermarkPdf', lowerKey: 'topic.watermarkPdfLower', thing: 'add-watermark-to-pdf' },
  { id: 'repair-pdf', kind: 'repair', titleKey: 'topic.repairPdf', lowerKey: 'topic.repairPdfLower', thing: 'repair-pdf' },
  { id: 'redact-pdf', kind: 'redact', titleKey: 'topic.redactPdf', lowerKey: 'topic.redactPdfLower', thing: 'redact-pdf' },
  { id: 'password-protect-pdf', kind: 'protect', titleKey: 'topic.protectPdf', lowerKey: 'topic.protectPdfLower', thing: 'password-protect-pdf' },
  { id: 'unlock-pdf', kind: 'protect', titleKey: 'topic.unlockPdf', lowerKey: 'topic.unlockPdfLower', thing: 'unlock-pdf' },
  { id: 'compare-pdf', kind: 'compare', titleKey: 'topic.comparePdf', lowerKey: 'topic.comparePdfLower', thing: 'compare-two-pdfs' },

  // The one page whose job begins without a PDF at all: a photograph of a
  // sheet of paper. Its first step is therefore its own — see `lp.step1Scan`.
  { id: 'scan-to-pdf', kind: 'scan', titleKey: 'topic.scanToPdf', lowerKey: 'topic.scanToPdfLower', thing: 'scan-to-pdf' },

  // Job 5 — the conversions. The largest search volume on this list by a wide
  // margin, and the family where every competitor asks for an upload: a
  // contract going to Word and a bank statement going to Excel are exactly
  // the documents people are least willing to post to a stranger's server.
  // These pages lead with the limits instead of hiding them, because the
  // conversion that disappoints is the one that promised a perfect copy —
  // see `expect.word` on columns and `expect.excel` on what is not a table.
  { id: 'pdf-to-word', kind: 'word', titleKey: 'topic.pdfToWord', lowerKey: 'topic.pdfToWordLower', thing: 'pdf-to-word' },
  { id: 'pdf-to-excel', kind: 'excel', titleKey: 'topic.pdfToExcel', lowerKey: 'topic.pdfToExcelLower', thing: 'pdf-to-excel' },
  { id: 'pdf-to-powerpoint', kind: 'powerpoint', titleKey: 'topic.pdfToPowerpoint', lowerKey: 'topic.pdfToPowerpointLower', thing: 'pdf-to-powerpoint' },
  { id: 'ocr-pdf', kind: 'ocr', titleKey: 'topic.ocrPdf', lowerKey: 'topic.ocrPdfLower', thing: 'ocr-pdf' },
  { id: 'pdf-to-pdfa', kind: 'pdfa', titleKey: 'topic.pdfToPdfa', lowerKey: 'topic.pdfToPdfaLower', thing: 'pdf-to-pdfa' },

  // The troubleshooting long tail. These answer the question first and offer
  // the tool second, which is both more honest and what ranks for them.
  { id: 'why-cant-edit', kind: 'text', titleKey: 'topic.whyCantEdit', lowerKey: 'topic.whyCantEditLower', thing: 'why-cant-i-edit-text-in-my-pdf', troubleshoot: true },
  { id: 'why-not-fillable', kind: 'fill', titleKey: 'topic.whyNotFillable', lowerKey: 'topic.whyNotFillableLower', thing: 'why-is-my-pdf-not-fillable', troubleshoot: true },
];

/** Locale folders already namespace the slug, so one slug serves every language. */
export function slugFor(localeCode, topic) {
  void localeCode;
  return topic.thing;
}

export function getTopic(id) {
  return TOPICS.find((t) => t.id === id);
}

export function allLandingPages() {
  const pages = [];
  for (const topic of TOPICS) {
    for (const locale of LOCALES) {
      const slug = slugFor(locale.code, topic);
      pages.push({
        key: `topic:${topic.id}`,
        topic,
        locale,
        slug,
        urlPath: locale.dir ? `${locale.dir}/${slug}` : slug,
      });
    }
  }
  return pages;
}

export function alternatesFor(topic) {
  return LOCALES.map((locale) => ({
    locale,
    urlPath: locale.dir ? `${locale.dir}/${slugFor(locale.code, topic)}` : slugFor(locale.code, topic),
  }));
}
