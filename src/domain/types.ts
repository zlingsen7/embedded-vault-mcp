import { z } from "zod";

export const SharedPackKindSchema = z.enum(["chip", "component", "board"]);
export type SharedPackKind = z.infer<typeof SharedPackKindSchema>;

export const PackKindSchema = z.enum(["chip", "component", "board", "project"]);
export type PackKind = z.infer<typeof PackKindSchema>;

export const AssetCategorySchema = z.enum(["sdk", "svd", "example", "note", "pdf"]);
export type AssetCategory = z.infer<typeof AssetCategorySchema>;

export const CATEGORY_SUBDIRS = {
  sdk: "sdk", svd: "svd", example: "examples", note: "notes", pdf: "pdfs",
} as const satisfies Record<AssetCategory, string>;

export const PdfSubtypeSchema = z.enum([
  "datasheet",
  "reference_manual",
  "schematic",
  "errata",
  "app_note",
  "general",
]);
export type PdfSubtype = z.infer<typeof PdfSubtypeSchema>;

export const SymbolKindSchema = z.enum(["function", "struct", "enum", "typedef", "macro"]);
export type SymbolKind = z.infer<typeof SymbolKindSchema>;

const WINDOWS_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const INVALID_PORTABLE_SEGMENT_RE = /[\x00-\x1f:<>\"|?*]|[. ]$/;

export function assertValidWindowsTargetPath(rel: string): void {
  if (!rel) return;
  for (const part of rel.split("/")) {
    if (!part) continue;
    if (INVALID_PORTABLE_SEGMENT_RE.test(part) || WINDOWS_RESERVED_DEVICE_RE.test(part)) {
      throw new Error(`Invalid Windows target path "${rel}"`);
    }
  }
}

export const PackSlugSchema = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9._-]{0,63}$/,
    "Invalid pack slug: must start with [a-z0-9] and be 1-64 chars of [a-z0-9._-]",
  )
  .refine(
    (slug) =>
      !slug.endsWith(".") &&
      !WINDOWS_RESERVED_DEVICE_RE.test(slug) &&
      slug !== "constructor" &&
      slug !== "prototype" &&
      slug !== "__proto__",
    "Invalid pack slug: trailing dots, Windows reserved names, and prototype keys are not allowed",
  );
export type PackSlug = z.infer<typeof PackSlugSchema>;

export type PackId = `${PackKind}:${string}`;

export function makePackId(kind: PackKind, slug: string): PackId {
  const validKind = PackKindSchema.parse(kind);
  const validSlug = PackSlugSchema.parse(slug);
  return `${validKind}:${validSlug}`;
}

export function parsePackId(id: string): { kind: PackKind; slug: PackSlug } {
  const colonIdx = id.indexOf(":");
  if (colonIdx <= 0) {
    throw new Error(`Invalid pack ID "${id}": expected "<kind>:<slug>"`);
  }
  const kind = PackKindSchema.parse(id.slice(0, colonIdx));
  const slug = PackSlugSchema.parse(id.slice(colonIdx + 1));
  return { kind, slug };
}

export const PackIdSchema = z
  .string()
  .superRefine((val, ctx) => {
    const colonIdx = val.indexOf(":");
    if (colonIdx <= 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Invalid pack ID "${val}"` });
      return;
    }
    if (!PackKindSchema.safeParse(val.slice(0, colonIdx)).success) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Invalid pack kind in "${val}"` });
    }
    if (!PackSlugSchema.safeParse(val.slice(colonIdx + 1)).success) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Invalid pack slug in "${val}"` });
    }
  })
  .transform((val): PackId => {
    const { kind, slug } = parsePackId(val);
    return `${kind}:${slug}`;
  });

export const SharedPackConfigSchema = z.object({
  kind: SharedPackKindSchema,
  slug: PackSlugSchema,
  name: z.string().min(1),
  description: z.string().default(""),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type SharedPackConfig = z.infer<typeof SharedPackConfigSchema>;

export const ProjectUsesSchema = z.object({
  chips: z.array(PackSlugSchema).default([]),
  components: z.array(PackSlugSchema).default([]),
  boards: z.array(PackSlugSchema).optional(),
});
export type ProjectUses = z.infer<typeof ProjectUsesSchema>;

export const LocalAssetBindingsSchema = z.object({
  sdk: z.array(z.string().min(1)).default([]),
  svd: z.array(z.string().min(1)).default([]),
  examples: z.array(z.string().min(1)).default([]),
  notes: z.array(z.string().min(1)).default([]),
  pdfs: z.array(z.string().min(1)).default([]),
});
export type LocalAssetBindings = z.infer<typeof LocalAssetBindingsSchema>;

export function emptyLocalAssets(): LocalAssetBindings {
  return { sdk: [], svd: [], examples: [], notes: [], pdfs: [] };
}

export const ProjectConfigSchema = z.object({
  kind: z.literal("project"),
  slug: PackSlugSchema,
  name: z.string().min(1),
  description: z.string().default(""),
  uses: ProjectUsesSchema.default({ chips: [], components: [] }),
  workspacePath: z.string().min(1).optional(),
  localAssets: LocalAssetBindingsSchema.default({
    sdk: [],
    svd: [],
    examples: [],
    notes: [],
    pdfs: [],
  }),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;

export const ManifestPacksSchema = z.object({
  chips: z.record(PackSlugSchema, SharedPackConfigSchema).default({}),
  components: z.record(PackSlugSchema, SharedPackConfigSchema).default({}),
  boards: z.record(PackSlugSchema, SharedPackConfigSchema).default({}),
  projects: z.record(PackSlugSchema, ProjectConfigSchema).default({}),
});

export function validateManifestPacks(manifest: z.infer<typeof ManifestPacksSchema>, ctx: z.RefinementCtx): void {
  for (const [key, entry] of Object.entries(manifest.chips)) {
    if (entry.kind !== "chip" || entry.slug !== key) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["chips", key],
        message: `Chip entry "${key}" must have kind "chip" and slug "${key}"`,
      });
    }
  }
  for (const [key, entry] of Object.entries(manifest.components)) {
    if (entry.kind !== "component" || entry.slug !== key) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["components", key],
        message: `Component entry "${key}" must have kind "component" and slug "${key}"`,
      });
    }
  }
  for (const [key, entry] of Object.entries(manifest.boards)) {
    if (entry.kind !== "board" || entry.slug !== key) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["boards", key],
        message: `Board entry "${key}" must have kind "board" and slug "${key}"`,
      });
    }
  }
  for (const [key, entry] of Object.entries(manifest.projects)) {
    if (entry.slug !== key) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["projects", key],
        message: `Project entry "${key}" must have slug "${key}"`,
      });
    }
  }
}

export const VaultManifestSchema = z
  .object({ version: z.literal(1), ...ManifestPacksSchema.shape })
  .superRefine(validateManifestPacks);
export type VaultManifest = z.infer<typeof VaultManifestSchema>;

export const WorkspaceLinkConfigSchema = z.object({
  project: PackSlugSchema,
  name: z.string().min(1).optional(),
  description: z.string().optional(),
  uses: ProjectUsesSchema.default({ chips: [], components: [] }),
  local_assets: LocalAssetBindingsSchema.partial().optional(),
});
export type WorkspaceLinkConfig = z.infer<typeof WorkspaceLinkConfigSchema>;

export const RegisterFieldSchema = z.object({
  name: z.string().min(1),
  bitOffset: z.number().int().nonnegative(),
  bitWidth: z.number().int().positive(),
  access: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
});
export type RegisterField = z.infer<typeof RegisterFieldSchema>;

export interface AssetRecord {
  id: number;
  packId: PackId;
  category: AssetCategory;
  relPath: string;
  absPath: string;
  sizeBytes: number;
  mtimeMs: number;
  contentHash: string;
  pdfSubtype: PdfSubtype | null;
  summary: string | null;
  origin: string;
}

export interface SymbolRecord {
  id: number;
  packId: PackId;
  assetId: number;
  name: string;
  kind: SymbolKind;
  peripheral: string | null;
  signature: string;
  docComment: string | null;
  bodyPreview: string | null;
  relPath: string;
  startLine: number;
  endLine: number;
}

export interface RegisterRecord {
  id: number;
  packId: PackId;
  assetId: number;
  peripheral: string;
  registerName: string;
  addressOffset: string;
  resetValue: string | null;
  sizeBits: number | null;
  access: string | null;
  description: string | null;
  fields: RegisterField[];
}

export interface ExampleRecord {
  id: number;
  packId: PackId;
  name: string;
  relDir: string;
  peripheral: string | null;
  summary: string;
  keyFiles: string[];
  tags: string[];
}

export interface NoteSectionRecord {
  id: number;
  packId: PackId;
  assetId: number;
  relPath: string;
  heading: string;
  level: number;
  content: string;
  startLine: number;
  endLine: number;
}

export type ScopeMode = "pack" | "project" | "workspace" | "all";

export interface ResolvedScope {
  mode: ScopeMode;
  allowedPackIds: PackId[];
  projectSlug?: PackSlug;
  workspaceDir?: string;
  localAssets: LocalAssetBindings;
  description: string;
}
