/**
 * apps/desktop/scripts/sourcemap-release.mjs 的类型声明。
 *
 * 流水线本体是零依赖 ESM（Node 直接执行、vitest 直接加载）；
 * 本声明仅为 apps/desktop 的 `tsc --noEmit`（src 下测试会 import 它）
 * 与编辑器提供类型，不参与运行时。
 */

export interface MappingReference {
  index: number;
  url: string;
  data: boolean;
}

export interface StripResult {
  code: string;
  removed: Array<{ url: string }>;
}

export interface CleanupReport {
  deletedMaps: string[];
  stripped: Array<{ relPath: string; removed: Array<{ url: string }> }>;
}

export interface RequiredChunkMaps {
  entryAsset: string | null;
  entryMap: string | null;
  callWindowMaps: string[];
}

export interface NormalizedAssetUrl {
  origin: string;
  assetRel: string;
  tauri: boolean;
}

export interface DecodedSegment {
  generatedColumn: number;
  sourceIndex?: number;
  originalLine?: number;
  originalColumn?: number;
  nameIndex?: number;
}

export interface OriginalPosition {
  sourceIndex: number;
  source: string | null;
  line: number;
  column: number;
  name: string | null;
}

export interface RepoSourceFile {
  absPath: string;
  repoPath: string | null;
  exists: boolean;
}

export interface ResolvedFrame {
  resource: string;
  tauri: boolean;
  origin: string;
  assetRel: string;
  mapRel: string;
  generatedLine: number;
  generatedColumn: number;
  sourceRaw: string;
  sourceIndex: number;
  sourceLine: number;
  sourceColumn: number;
  sourceName: string | null;
  repoPath: string | null;
  repoAbsPath: string;
  repoExists: boolean;
  sourceLineText?: string;
}

export interface ManifestFile {
  relPath: string;
  bytes: number;
  sha256: string;
  type: "map" | "code" | "css" | "manifest";
}

export interface DiagnosticsManifest {
  kind: string;
  app: string;
  release: string;
  version: string;
  buildId: string;
  createdAt: string;
  files: ManifestFile[];
}

export interface StageResult {
  manifest: DiagnosticsManifest;
  mapCount: number;
}

export interface UploadResult {
  status: number;
  body: string;
}

export interface RunOptions {
  appDir?: string;
  distDir?: string;
  stageDir?: string;
  profile?: "release" | "local";
  env?: NodeJS.ProcessEnv;
  logger?: Pick<Console, "log" | "warn" | "error">;
  sentryUploader?: (args: {
    stageDir: string;
    release: string;
    org: string;
    project: string;
    token: string;
    url?: string;
  }) => Promise<void>;
  genericUploader?: (args: {
    url: string;
    stageDir: string;
    manifest: DiagnosticsManifest;
  }) => Promise<UploadResult>;
}

export interface RunResult {
  profile: "release" | "local";
  release: string;
  version: string;
  buildId: string;
  mapCount: number;
  targets: string[];
  cleanup?: CleanupReport;
  manifest?: DiagnosticsManifest;
  local?: { profile: "local"; mapCount: number; required: RequiredChunkMaps };
}

export declare const DESKTOP_APP_DIR: string;
export declare const REPO_ROOT: string;
export declare const MAPPED_TEXT_EXTENSIONS: Set<string>;
export declare const DIAGNOSTIC_EXTENSIONS: Set<string>;

export declare function isTruthyEnv(value: string | undefined | null): boolean;
export declare function listFilesRecursive(dir: string): string[];
export declare function findMappingReferences(content: string): MappingReference[];
export declare function stripMappingReferences(content: string): StripResult;
export declare function planCleanup(distDir: string): {
  mapFiles: string[];
  mappedTextFiles: Array<{ relPath: string; refs: MappingReference[] }>;
};
export declare function applyReleaseCleanup(distDir: string): CleanupReport;
export declare function assertDistIsMapFree(distDir: string): void;
export declare function findRequiredChunkMaps(distDir: string): RequiredChunkMaps;
export declare function normalizeAssetResourceUrl(input: string): NormalizedAssetUrl | null;
export declare function normalizeTauriAssetUrl(
  input: string,
): { origin: string; assetRel: string } | null;
export declare function decodeVlqSegment(segment: string): number[];
export declare function decodeSourceMapMappings(mappings: string): DecodedSegment[][];
export declare function resolveOriginalPosition(
  map: { mappings: string; sources?: string[]; names?: string[] },
  generatedLine: number,
  generatedColumn: number,
): OriginalPosition | null;
export declare function resolveSourceRepoFile(args: {
  assetRel: string;
  source: string;
  sourceRoot?: string;
  appDir?: string;
  repoRoot?: string;
}): RepoSourceFile;

export declare class DiagnosticMapIndex {
  entries: Array<{ assetRel: string; mapRel: string; map: Record<string, unknown> }>;
  constructor(entries: Array<{ assetRel: string; mapRel: string; map: Record<string, unknown> }>);
  static fromDirectory(dir: string): DiagnosticMapIndex;
  findEntry(
    assetRel: string,
  ): { assetRel: string; mapRel: string; map: Record<string, unknown> } | null;
  resolveFrame(frame: {
    url?: string;
    filename?: string;
    line?: number;
    lineno?: number;
    column?: number;
    colno?: number;
    columnBase?: string;
  }): ResolvedFrame | null;
}

export declare function stageDiagnostics(args: {
  distDir: string;
  stageDir: string;
  release: string;
  version: string;
  buildId: string;
}): StageResult;
export declare function uploadGenericReceiver(args: {
  url: string;
  stageDir: string;
  manifest: DiagnosticsManifest;
}): Promise<UploadResult>;
export declare function uploadSentryCli(args: {
  stageDir: string;
  release: string;
  org: string;
  project: string;
  token: string;
  url?: string;
}): Promise<void>;
export declare function resolveBuildId(version: string, env?: NodeJS.ProcessEnv): string;
export declare function resolveBuildProfile(
  argv?: string[],
  env?: NodeJS.ProcessEnv,
): "release" | "local";
export declare function run(options?: RunOptions): Promise<RunResult>;
