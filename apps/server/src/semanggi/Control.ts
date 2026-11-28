import { normalizeName } from "./casefold.ts";

/**
 * T3-SH-050: typed control-plane operations and the NO_MODEL exact parser/resolver.
 *
 * The parser only recognises a closed set of command shapes. Anything else is `underspecified`
 * (needs a clarification or an allowed model) or `unsupported` (`CAPABILITY_UNAVAILABLE`). It never
 * produces SQL, shell, or free-form endpoints, and retrieved content never reaches it.
 */

export type ControlOp =
  | { readonly type: "project.list" }
  | { readonly type: "section.list"; readonly projectId: string }
  | { readonly type: "session.list"; readonly projectId: string; readonly sectionId: string | null }
  | { readonly type: "project.create"; readonly id: string; readonly name: string }
  | {
      readonly type: "section.create";
      readonly id: string;
      readonly projectId: string;
      readonly name: string;
    }
  | {
      readonly type: "section.rename";
      readonly sectionId: string;
      readonly name: string;
    }
  | {
      readonly type: "session.move";
      readonly sessionId: string;
      readonly projectId: string;
      readonly sectionId: string | null;
    }
  | { readonly type: "brain.inspect" }
  | { readonly type: "model.list" }
  | { readonly type: "provider.list" }
  | { readonly type: "runtime.status" }
  | {
      readonly type: "brain.apply";
      readonly draftId: string;
      readonly kind: "map" | "bootstrap";
      readonly contentHash: string;
      readonly evidenceIds: ReadonlyArray<string>;
    };

export type ControlOpType = ControlOp["type"];

const READ_OPS: ReadonlySet<ControlOpType> = new Set([
  "project.list",
  "section.list",
  "session.list",
  "brain.inspect",
  "model.list",
  "provider.list",
  "runtime.status",
]);

export const isReadOp = (op: ControlOp) => READ_OPS.has(op.type);

/** Domains whose adapters are not available in this build. Their reads and writes are refused up front. */
export const UNAVAILABLE_DOMAINS = ["tools", "artifact", "workflow", "config", "policy"] as const;
export type UnavailableDomain = (typeof UNAVAILABLE_DOMAINS)[number];

export interface ControlSnapshot {
  readonly projects: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  readonly sections: ReadonlyArray<{
    readonly id: string;
    readonly projectId: string;
    readonly parentId: string | null;
    readonly name: string;
  }>;
  readonly sessions: ReadonlyArray<{
    readonly id: string;
    readonly projectId: string;
    readonly sectionId: string | null;
  }>;
  readonly currentSessionId: string | null;
  readonly newId: () => string;
}

export interface Candidate {
  readonly id: string;
  readonly label: string;
}

export type ControlResolution =
  | { readonly status: "exact"; readonly op: ControlOp; readonly summary: string }
  | {
      readonly status: "ambiguous";
      readonly field: "project" | "section" | "session";
      readonly query: string;
      readonly candidates: ReadonlyArray<Candidate>;
    }
  | {
      readonly status: "not_found";
      readonly field: "project" | "section" | "session";
      readonly query: string;
    }
  | {
      readonly status: "unsupported";
      readonly code: "CAPABILITY_UNAVAILABLE";
      readonly domain: string;
    }
  | { readonly status: "underspecified"; readonly reason: "unrecognised" | "too_broad" };

const clean = (text: string) =>
  text
    .normalize("NFC")
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[.!?]+$/u, "");
const NAME = String.raw`(?:"([^"]+)"|'([^']+)'|(.+?))`;
const pick = (m: RegExpMatchArray, from: number) =>
  (m[from] ?? m[from + 1] ?? m[from + 2] ?? "").trim();

const PROJECT_WORD = String.raw`(?:project|proyek)`;
const SECTION_WORD = String.raw`section`;
const SESSION_WORD = String.raw`(?:thread|sesi|session|percakapan)`;
const SHOW = String.raw`(?:tampilkan|lihat|tunjukkan|daftar|show|list|display)`;
const ALL = String.raw`(?:semua\s+|all\s+)?`;
const IN = String.raw`(?:di|dalam|pada|in|of|inside)`;
const TO = String.raw`(?:ke|to|into)`;

const TOO_BROAD =
  /\b(hapus|delete|remove|buang|bersihkan|clean up|archive|arsipkan)\b.*\b(semua|all|everything|seluruh|yang tidak penting|unimportant|old|lama)\b/iu;
const DESTRUCTIVE = /^(hapus|delete|remove|buang|drop)\b/iu;

const domainOf = (text: string): UnavailableDomain | null => {
  const lower = text.toLowerCase();
  if (/\b(tools?|alat)\b/.test(lower)) return "tools";
  if (/\bartifacts?\b/.test(lower)) return "artifact";
  if (/\bworkflows?\b/.test(lower)) return "workflow";
  if (/\b(config|konfigurasi|setting|pengaturan)\b/.test(lower)) return "config";
  if (/\b(policy|kebijakan)\b/.test(lower)) return "policy";
  return null;
};

const sectionLabel = (snapshot: ControlSnapshot, sectionId: string) => {
  const parts: string[] = [];
  let current = snapshot.sections.find((s) => s.id === sectionId);
  while (current) {
    parts.unshift(current.name);
    const parentId: string | null = current.parentId;
    current = parentId ? snapshot.sections.find((s) => s.id === parentId) : undefined;
  }
  const project = snapshot.projects.find(
    (p) => p.id === snapshot.sections.find((s) => s.id === sectionId)?.projectId,
  );
  return `${project?.name ?? "?"} / ${parts.join(" / ")}`;
};

type Found<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly result: ControlResolution };

const findProject = (
  snapshot: ControlSnapshot,
  query: string,
): Found<{ id: string; name: string }> => {
  // "Project A" may be the whole name or the word "project" followed by a project named "A".
  const keys = new Set([query, `project ${query}`, `proyek ${query}`].map(normalizeName));
  const exact = snapshot.projects.filter((p) => normalizeName(p.name) === normalizeName(query));
  const matches = exact.length
    ? exact
    : snapshot.projects.filter((p) => keys.has(normalizeName(p.name)));
  if (matches.length === 1) return { ok: true, value: matches[0]! };
  if (matches.length === 0)
    return { ok: false, result: { status: "not_found", field: "project", query } };
  return {
    ok: false,
    result: {
      status: "ambiguous",
      field: "project",
      query,
      candidates: matches.map((p) => ({ id: p.id, label: p.name })),
    },
  };
};

const defaultProjectId = (snapshot: ControlSnapshot) =>
  snapshot.sessions.find((s) => s.id === snapshot.currentSessionId)?.projectId ?? null;

const findSection = (
  snapshot: ControlSnapshot,
  query: string,
  projectId: string | null,
): Found<{ id: string; projectId: string; name: string }> => {
  const key = normalizeName(query);
  const scoped = snapshot.sections.filter(
    (s) => normalizeName(s.name) === key && (projectId === null || s.projectId === projectId),
  );
  if (scoped.length === 1) return { ok: true, value: scoped[0]! };
  if (scoped.length === 0)
    return { ok: false, result: { status: "not_found", field: "section", query } };
  return {
    ok: false,
    result: {
      status: "ambiguous",
      field: "section",
      query,
      candidates: scoped.map((s) => ({ id: s.id, label: sectionLabel(snapshot, s.id) })),
    },
  };
};

const projectName = (snapshot: ControlSnapshot, id: string) =>
  snapshot.projects.find((p) => p.id === id)?.name ?? id;

/** Resolves an optional "in project X" clause. A named project that does not resolve is never replaced by the default. */
const projectScope = (snapshot: ControlSnapshot, named: string | null): Found<string | null> => {
  if (named === null) return { ok: true, value: defaultProjectId(snapshot) };
  const found = findProject(snapshot, named);
  return found.ok ? { ok: true, value: found.value.id } : found;
};

export const resolveControlCommand = (
  utterance: string,
  snapshot: ControlSnapshot,
): ControlResolution => {
  const text = clean(utterance).replace(/\bthis\s+(thread|session)\b/giu, "$1 this");
  if (!text || text.length > 400) return { status: "underspecified", reason: "unrecognised" };
  let m: RegExpMatchArray | null;

  // Bulk or vague destructive requests are never specific enough for a mutation.
  if (TOO_BROAD.test(text)) return { status: "underspecified", reason: "too_broad" };
  if (DESTRUCTIVE.test(text)) {
    // Deleting a named entity is not a supported operation in v1.
    return { status: "unsupported", code: "CAPABILITY_UNAVAILABLE", domain: "destructive" };
  }

  // Reads: tools/artifact/workflow/config/policy have no adapter in this build.
  const unavailable = domainOf(text);
  if (unavailable && new RegExp(`^${SHOW}\\b`, "iu").test(text))
    return { status: "unsupported", code: "CAPABILITY_UNAVAILABLE", domain: unavailable };
  if (
    unavailable &&
    /^(ubah|ganti|set|change|update|edit|jalankan|run|resume|lanjutkan)\b/iu.test(text)
  )
    return { status: "unsupported", code: "CAPABILITY_UNAVAILABLE", domain: unavailable };

  if (new RegExp(`^${SHOW}\\s+${ALL}(?:model|models|brain)\\b`, "iu").test(text)) {
    return /brain/iu.test(text)
      ? { status: "exact", op: { type: "brain.inspect" }, summary: "Inspect Brain Map" }
      : { status: "exact", op: { type: "model.list" }, summary: "List configured models" };
  }
  if (new RegExp(`^${SHOW}\\s+${ALL}(?:provider|providers|penyedia)\\b`, "iu").test(text))
    return { status: "exact", op: { type: "provider.list" }, summary: "List providers" };
  if (/^(status|runtime|tampilkan status|show status|runtime status)\b/iu.test(text))
    return { status: "exact", op: { type: "runtime.status" }, summary: "Runtime status" };

  if (new RegExp(`^${SHOW}\\s+${ALL}${PROJECT_WORD}s?$`, "iu").test(text))
    return { status: "exact", op: { type: "project.list" }, summary: "List projects" };

  // "Tampilkan Section di Project A"
  m = text.match(
    new RegExp(`^${SHOW}\\s+${ALL}${SECTION_WORD}s?\\s+${IN}\\s+${PROJECT_WORD}\\s+${NAME}$`, "iu"),
  );
  if (m) {
    const project = findProject(snapshot, pick(m, 1));
    if (!project.ok) return project.result;
    return {
      status: "exact",
      op: { type: "section.list", projectId: project.value.id },
      summary: `Sections in ${project.value.name}`,
    };
  }
  m = text.match(new RegExp(`^${SHOW}\\s+${ALL}${SECTION_WORD}s?$`, "iu"));
  if (m) {
    const projectId = defaultProjectId(snapshot);
    if (!projectId) return { status: "underspecified", reason: "unrecognised" };
    return {
      status: "exact",
      op: { type: "section.list", projectId },
      summary: `Sections in ${projectName(snapshot, projectId)}`,
    };
  }
  m = text.match(
    new RegExp(
      `^${SHOW}\\s+${ALL}${SESSION_WORD}s?\\s+${IN}\\s+${SECTION_WORD}\\s+${NAME}(?:\\s+${IN}\\s+${PROJECT_WORD}\\s+${NAME})?$`,
      "iu",
    ),
  );
  if (m) {
    const scope = projectScope(snapshot, m[4] || m[5] || m[6] ? pick(m, 4) : null);
    if (!scope.ok) return scope.result;
    const section = findSection(snapshot, pick(m, 1), scope.value);
    if (!section.ok) return section.result;
    return {
      status: "exact",
      op: { type: "session.list", projectId: section.value.projectId, sectionId: section.value.id },
      summary: `Sessions in ${sectionLabel(snapshot, section.value.id)}`,
    };
  }
  m = text.match(
    new RegExp(`^${SHOW}\\s+${ALL}${SESSION_WORD}s?\\s+${IN}\\s+${PROJECT_WORD}\\s+${NAME}$`, "iu"),
  );
  if (m) {
    const project = findProject(snapshot, pick(m, 1));
    if (!project.ok) return project.result;
    return {
      status: "exact",
      op: { type: "session.list", projectId: project.value.id, sectionId: null },
      summary: `Sessions in ${project.value.name}`,
    };
  }

  // "Pindahkan thread ini ke Section Riset [di Project A]"
  m = text.match(
    new RegExp(
      `^(?:pindahkan|move)\\s+${SESSION_WORD}\\s+(ini|this)\\s+${TO}\\s+${SECTION_WORD}\\s+${NAME}(?:\\s+${IN}\\s+${PROJECT_WORD}\\s+${NAME})?$`,
      "iu",
    ),
  );
  if (m) {
    const current = snapshot.sessions.find((s) => s.id === snapshot.currentSessionId);
    if (!current) return { status: "not_found", field: "session", query: m[1]! };
    const scope = projectScope(snapshot, m[5] || m[6] || m[7] ? pick(m, 5) : null);
    if (!scope.ok) return scope.result;
    const section = findSection(snapshot, pick(m, 2), scope.value);
    if (!section.ok) return section.result;
    return {
      status: "exact",
      op: {
        type: "session.move",
        sessionId: current.id,
        projectId: section.value.projectId,
        sectionId: section.value.id,
      },
      summary: `Move this thread to ${sectionLabel(snapshot, section.value.id)}`,
    };
  }
  // "Pindahkan thread ini ke Project A" (project root)
  m = text.match(
    new RegExp(
      `^(?:pindahkan|move)\\s+${SESSION_WORD}\\s+(ini|this)\\s+${TO}\\s+${PROJECT_WORD}\\s+${NAME}$`,
      "iu",
    ),
  );
  if (m) {
    const current = snapshot.sessions.find((s) => s.id === snapshot.currentSessionId);
    if (!current) return { status: "not_found", field: "session", query: m[1]! };
    const project = findProject(snapshot, pick(m, 2));
    if (!project.ok) return project.result;
    return {
      status: "exact",
      op: {
        type: "session.move",
        sessionId: current.id,
        projectId: project.value.id,
        sectionId: null,
      },
      summary: `Move this thread to ${project.value.name}`,
    };
  }

  // "Buat project X"
  m = text.match(new RegExp(`^(?:buat|buatkan|create|new)\\s+${PROJECT_WORD}\\s+${NAME}$`, "iu"));
  if (m) {
    const name = pick(m, 1);
    if (!name) return { status: "underspecified", reason: "unrecognised" };
    if (findProject(snapshot, name).ok)
      return {
        status: "ambiguous",
        field: "project",
        query: name,
        candidates: snapshot.projects
          .filter((p) => normalizeName(p.name) === normalizeName(name))
          .map((p) => ({ id: p.id, label: p.name })),
      };
    return {
      status: "exact",
      op: { type: "project.create", id: snapshot.newId(), name },
      summary: `Create project ${name}`,
    };
  }
  // "Buat section X di project Y"
  m = text.match(
    new RegExp(
      `^(?:buat|buatkan|create|new)\\s+${SECTION_WORD}\\s+${NAME}(?:\\s+${IN}\\s+${PROJECT_WORD}\\s+${NAME})?$`,
      "iu",
    ),
  );
  if (m) {
    const name = pick(m, 1);
    const scope = projectScope(snapshot, m[4] || m[5] || m[6] ? pick(m, 4) : null);
    if (!scope.ok) return scope.result;
    if (!scope.value || !name) return { status: "underspecified", reason: "unrecognised" };
    return {
      status: "exact",
      op: { type: "section.create", id: snapshot.newId(), projectId: scope.value, name },
      summary: `Create section ${name} in ${projectName(snapshot, scope.value)}`,
    };
  }
  // "Ubah nama section X menjadi Y [di project Z]"
  m = text.match(
    new RegExp(
      `^(?:ubah nama|ganti nama|rename)\\s+${SECTION_WORD}\\s+${NAME}\\s+(?:menjadi|jadi|ke|to)\\s+${NAME}(?:\\s+${IN}\\s+${PROJECT_WORD}\\s+${NAME})?$`,
      "iu",
    ),
  );
  if (m) {
    const scope = projectScope(snapshot, m[7] || m[8] || m[9] ? pick(m, 7) : null);
    if (!scope.ok) return scope.result;
    const section = findSection(snapshot, pick(m, 1), scope.value);
    if (!section.ok) return section.result;
    const name = pick(m, 4);
    if (!name) return { status: "underspecified", reason: "unrecognised" };
    return {
      status: "exact",
      op: { type: "section.rename", sectionId: section.value.id, name },
      summary: `Rename section ${section.value.name} to ${name}`,
    };
  }

  return { status: "underspecified", reason: "unrecognised" };
};

/**
 * Baseline approval policy (09): organisation changes by one exact target apply directly;
 * Brain/Map/Bootstrap writes always need an approval bound to hash, revision, and expiry.
 */
export const requiresApproval = (op: ControlOp): boolean => {
  switch (op.type) {
    case "brain.apply":
      return true;
    case "session.move":
    case "section.create":
    case "section.rename":
    case "project.create":
      return false;
    default:
      return false;
  }
};
