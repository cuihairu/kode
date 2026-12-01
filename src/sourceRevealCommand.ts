/**
 * Source reveal command id (IDE-ARC-001 extraction): low-level consumers such
 * as eventApi/generatedSourceLenses used to reverse-import all of
 * languageProviders for this one constant; the constant moved here to cut
 * that dependency edge. The command semantics (own open chain: showTextDocument
 * followed by an explicit revealRange with the selection, and clicking again
 * after going back still scrolls back — batch 159) stay with the
 * revealSourceCommand implementation in languageProviders.
 */
export const KBENGINE_SOURCE_REVEAL_COMMAND = 'kbengine.source.reveal';
