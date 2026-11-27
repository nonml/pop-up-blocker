export type SourceFormat = 'domains' | 'hosts';
export type SourceCategory = 'ads' | 'threat';

export interface SourceConfig {
  id: string;
  /** Primary URL first, then mirrors. Every URL must be https. */
  urls: string[];
  format: SourceFormat;
  maxBytes: number;
  minEntries: number;
  category: SourceCategory;
  license: string;
  /** Free text for maintainers, such as observed counts. Not used by the pipeline. */
  notes?: string;
}

export interface SourcesFile {
  schemaVersion: 1;
  sources: SourceConfig[];
}

/** Metadata stored beside each last-good copy (`<id>.meta.json`). */
export interface SourceMeta {
  id: string;
  sha256: string;
  fetchedAt: string;
  count: number;
  url?: string;
  etag?: string;
  lastModified?: string;
}

export interface ParseResult {
  /** Unique, normalised domains in first-seen order. */
  domains: string[];
  /** Lines that looked like entries but failed validation. */
  invalid: number;
  /** Entry lines considered (excludes comments, blanks and local-only names). */
  total: number;
}

export type SourceStatus = 'updated' | 'not-modified' | 'kept-last-good' | 'offline' | 'failed';

export interface SourceReport {
  id: string;
  status: SourceStatus;
  count: number;
  reason?: string;
}

export interface PipelineResult {
  blocklistPath: string;
  count: number;
  sources: SourceReport[];
  /** Allow entries that sit under a blocked ancestor. The set model cannot express these exceptions. */
  blockedAncestorAllows: string[];
}
