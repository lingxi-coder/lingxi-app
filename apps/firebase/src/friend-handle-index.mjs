// Store one entry per distinct trigram. The entry's document ID is the handle
// so prefix and substring queries keep the same alphabetical order.
function handleGramParts(handle) {
  const grams = new Map();
  for (let start = 0; start <= handle.length - 3; start++) {
    const gram = handle.slice(start, start + 3);
    if (!grams.has(gram)) grams.set(gram, { parts: new Set(), interiorParts: new Set() });
    const { parts, interiorParts } = grams.get(gram);
    for (let end = start + 3; end <= handle.length; end++) {
      const part = handle.slice(start, end);
      parts.add(part);
      // Prefix matches have their own query, even if they also occur internally.
      if (start > 0 && !handle.startsWith(part)) interiorParts.add(part);
    }
  }
  return grams;
}

// Distinct collection IDs also keep a collection-scoped index within its trigram.
export const handleGramEntries = (db, gram) => db.collection(`friendHandleGrams/${gram}/postings_${gram}`);

export function writeHandleGrams(db, writer, uid, before, after) {
  if (before && before !== after) {
    for (const gram of handleGramParts(before).keys()) writer.delete(handleGramEntries(db, gram).doc(before));
  }
  for (const [gram, { parts, interiorParts }] of handleGramParts(after ?? '')) {
    writer.set(handleGramEntries(db, gram).doc(after), { uid, parts: [...parts], interiorParts: [...interiorParts] });
  }
}
