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
