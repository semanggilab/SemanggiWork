export type ReasoningNeed = "none" | "low" | "medium" | "high";
export type Criticality = "low" | "medium" | "high";

export interface Assessment {
  readonly reasoningNeed: ReasoningNeed;
  readonly criticality: Criticality;
  /** 0–1. Below `CLARIFY_BELOW` the caller must ask the person instead of acting. */
  readonly confidence: number;
  readonly source: "rules";
}

export const CLARIFY_BELOW = 0.5;

const COMMAND_VERBS =
  /^(tampilkan|daftar|pindahkan|ganti nama|arsipkan|buka|cari|show|list|rename|open|search|move|archive)\b/;
const HIGH =
  /\b(rancang|design|audit|arsitektur|architecture|migrasi|migration|selidiki|investigate|deadlock|trade-?off|buktikan|prove|keamanan|security|produksi|production)\b/;
const MEDIUM =
  /\b(tambahkan|add|refactor|perbaiki|fix|tulis fungsi|write a function|tes|test|tests|bug|implement|implementasikan)\b/;
const LOW =
  /\b(ringkas|summarize|summarise|terjemahkan|translate|apa nama|what is|judul|title|ekstrak|extract)\b/;
const DESTRUCTIVE = /\b(hapus|delete|arsipkan|archive|drop)\b/;

/** L0/L1 rules: exact typed commands and keyword lookup. No model, works offline. */
export const assess = (input: string): Assessment => {
  const text = input.trim().toLowerCase();
  const words = text.split(/\s+/).filter(Boolean).length;
  if (COMMAND_VERBS.test(text) && words <= 12)
    return {
      reasoningNeed: "none",
      criticality: DESTRUCTIVE.test(text) ? "medium" : "low",
      confidence: 0.9,
      source: "rules",
    };
  if (HIGH.test(text) || (DESTRUCTIVE.test(text) && /\b(semua|seluruh|all)\b/.test(text)))
    return { reasoningNeed: "high", criticality: "high", confidence: 0.75, source: "rules" };
  if (MEDIUM.test(text))
    return { reasoningNeed: "medium", criticality: "medium", confidence: 0.7, source: "rules" };
  if (LOW.test(text))
    return { reasoningNeed: "low", criticality: "low", confidence: 0.7, source: "rules" };
  return { reasoningNeed: "medium", criticality: "medium", confidence: 0.3, source: "rules" };
};
