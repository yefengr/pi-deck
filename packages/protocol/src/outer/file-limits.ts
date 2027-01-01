export const FILE_BLOCK_BYTES = 256 * 1024;
export const FILE_TRANSFER_MAX_BYTES = 200 * 1024 * 1024;
export const FILE_ROUTE_HEADER_BYTES = 2 * 1024;
export const FILE_BUSINESS_HEADER_BYTES = 4 * 1024;

// magic (4), Outer version (1), route and business header lengths (2 + 2).
export const FILE_PREFIX_BYTES = 9;
export const FILE_FRAME_BYTES = FILE_PREFIX_BYTES + FILE_ROUTE_HEADER_BYTES + FILE_BUSINESS_HEADER_BYTES + FILE_BLOCK_BYTES;
