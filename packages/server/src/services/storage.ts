// Object storage facade for media (images, videos, files): S3/MinIO or local folder (single-installer mode).
// Wire-compatible with server/server/services/storage_service.py signatures and URL formats.
// Split by responsibility into:
// - storage-signing.ts:   key validation & HMAC URL signing/verification
// - storage-local.ts:     local filesystem backend, MIME helpers, Range streams & stale local multipart cleanup
// - storage-s3.ts:        S3/MinIO client, bucket lifecycle, object CRUD, Range streaming & media writers
// - storage-multipart.ts: S3/local multipart uploads, streaming video upload & stale S3 multipart abort
// - storage-gc.ts:        storage_object_refs indexing, conversation media cleanup & bounded orphan GC

export {
  fileMediaKey,
  fileSignatureOk,
  MEDIA_FILE_PREFIX,
  MEDIA_IMAGE_PREFIX,
  MEDIA_URL_PERIOD,
  MEDIA_VIDEO_PREFIX,
  mediaKey,
  mediaSignatureOk,
  mediaUrlEpoch,
  shareFileSignatureOk,
  signFileUrl,
  signMediaLinksInText,
  signMediaUrl,
  signSharedDeviceLinksInText,
  signSharedImageEntry,
  signShareFileParams,
  signVideoLinksInText,
  signVideoUrl,
  videoMediaKey,
  videoSignatureOk,
  type SignSharedDeviceLinksOptions,
} from "./storage-signing";

export {
  cleanupStaleLocalMultipartDirs,
  guessMimeFromExt,
} from "./storage-local";

export {
  BUCKET_LIFECYCLE_RULES,
  deleteObject,
  ensureBucketLifecycle,
  getBytes,
  headFileObject,
  headRawObject,
  headVideoObject,
  isS3Configured,
  openRangeStream,
  openRawRangeStream,
  readFileRange,
  readVideoRange,
  storeImageB64,
  storeVideoBytes,
  uploadBytes,
  uploadFileToS3,
} from "./storage-s3";

export {
  abortMultipartUpload,
  abortStaleS3MultipartUploads,
  completeMultipartUpload,
  startMultipartUpload,
  storeVideoStream,
  uploadMultipartPart,
  type MultipartBackend,
} from "./storage-multipart";

export {
  backfillStorageObjectRefs,
  cleanupConversationMedia,
  cleanupOrphanUploadedFiles,
  deleteStorageObjectRefs,
  extractContentAddressedImageKeys,
  extractConversationMediaKeys,
  extractStorageKeysFromValue,
  ORPHAN_GC_PREFIXES,
  recordStorageObjectRefs,
  STORAGE_REFS_BACKFILLED_KEY,
  syncConversationStorageRefs,
  type StorageObjectRefInput,
  type StorageRefsBackfillResult,
} from "./storage-gc";
