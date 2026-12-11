export const MAX_FILE_BYTES = 20_971_520;

/** Never read past this: a map of several hundred MB would not fit in one string. */
export const MAX_READ_BYTES = 104_857_600;

export const MAX_REQUEST_BYTES = 62_914_560;

export const RECOMMENDED_BATCH_BYTES = 16_777_216;

export const CONSERVATIVE_BATCH_BYTES = 6_000_000;

export const MAX_NAME_BYTES = 64;

export const MAX_SYMBOL_FILE_BYTES = 67_108_864;

export const MAX_SYMBOL_FILES = 4;

export const MAX_FILES = 100;

export const MAX_HASHES = 5_000;

export const REQUIRED_SCOPE = 'cli';

export const DEFAULT_HOST = 'https://in.tasalio.com';
