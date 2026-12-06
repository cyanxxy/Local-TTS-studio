/**
 * eSpeak NG American English output rewritten in misaki's phoneme alphabet,
 * for the browser models trained on misaki phonemes (Paradee, Kitten TTS 2).
 * Both steps come from code their authors ship: kokoro-js 1.2.1's fixes to
 * raw eSpeak output, then misaki's own eSpeak-to-misaki table (as adapted in
 * Paradee's web/misaki.js). Every rule rewrites within a run of words, so a
 * caller may apply it to each run separately and keep source offsets.
 */

/** kokoro-js 1.2.1's American English fixes to raw eSpeak output. */
export function applyKokoroPhonemeFixes(phonemes: string): string {
  return phonemes
    .replace(/kəkˈoːɹoʊ/g, "kˈoʊkəɹoʊ")
    .replace(/kəkˈɔːɹəʊ/g, "kˈəʊkəɹəʊ")
    .replace(/ʲ/g, "j")
    .replace(/r/g, "ɹ")
    .replace(/x/g, "k")
    .replace(/ɬ/g, "l")
    .replace(/(?<=[a-zɹː])(?=hˈʌndɹɪd)/g, " ")
    .replace(/ z(?=[;:,.!?¡¿—…"«»“” ]|$)/g, "z")
    .replace(/(?<=nˈaɪn)ti(?!ː)/g, "di")
    .trim();
}

// Paradee's web/misaki.js (Apache-2.0): misaki's own eSpeak-to-misaki table
// (misaki/espeak.py, EspeakFallback, American English), adapted to eSpeak
// output without diphthong tie marks. Order matters.
const ESPEAK_TO_MISAKI: ReadonlyArray<readonly [string, string]> = [
  ["ʔˌn̩", "ʔn"], ["ʔn̩", "ʔn"],
  ["aɪ", "I"], ["aʊ", "W"],
  ["dʒ", "ʤ"],
  ["eɪ", "A"], ["e", "A"],
  ["tʃ", "ʧ"],
  ["ɔɪ", "Y"],
  ["ʲo", "jo"], ["ʲə", "jə"], ["ʲ", ""],
  ["ɚ", "əɹ"],
  ["r", "ɹ"],
  ["x", "k"], ["ç", "k"],
  ["ɬ", "l"],
  ["̃", ""],
];

export function espeakToMisaki(phonemes: string): string {
  let result = phonemes;
  for (const [from, to] of ESPEAK_TO_MISAKI) result = result.split(from).join(to);
  result = result.replace(/(\S)̩/gu, "ᵊ$1").replace(/̩/g, "");
  // misaki writes a word-final syllabic l as ᵊl (naval -> nˈAvᵊl).
  result = result.replace(/əl(?=[\s;:,.!?—…"“”()]|$)/gu, "ᵊl");
  // misaki maps ɐ to ə, except that its lexicon keeps ɐ for the article "a".
  result = result.replace(/ɐ(?![\s;:,.!?—…"“”()]|$)/gu, "ə");
  result = result.split("oʊ").join("O")
    .split("ɜːɹ").join("ɜɹ")
    .split("ɜː").join("ɜɹ")
    .split("ɪə").join("iə")
    .split("ː").join("");
  result = result.split("o").join("ɔ");
  return result.split("ɾ").join("T").split("ʔ").join("t");
}

/** kokoro-js's eSpeak fixes followed by the eSpeak-to-misaki table. */
export function americanEspeakToMisaki(phonemes: string): string {
  return espeakToMisaki(applyKokoroPhonemeFixes(phonemes));
}
