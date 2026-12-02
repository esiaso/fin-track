import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { promises as fs } from 'fs';
import { dirname, join, resolve } from 'path';
import { CreateBucketCommand, GetObjectCommand, HeadBucketCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

export interface ObjectStore {
  readonly name: 'local' | 's3';
  put(key: string, body: Buffer, contentType: string, sha256: string): Promise<void>;
  get(key: string): Promise<Buffer>;
  ready(): Promise<void>;
}

/** Files on a local disk: development and tests only (the API refuses it in production unless STORAGE_ALLOW_LOCAL=true). */
export class LocalStore implements ObjectStore {
  readonly name = 'local' as const;
  constructor(private readonly root: string) {}
  private path(key: string) {
    const p = resolve(this.root, key);
    if (!p.startsWith(resolve(this.root) + '/')) throw new Error('Invalid storage key');
    return p;
  }
  async put(key: string, body: Buffer) {
    const p = this.path(key);
    await fs.mkdir(dirname(p), { recursive: true });
    // wx: never overwrite an object that is already stored.
    await fs.writeFile(p, body, { flag: 'wx' });
  }
  get(key: string) {
    return fs.readFile(this.path(key));
  }
  async ready() {
    await fs.mkdir(this.root, { recursive: true });
  }
}

/** MinIO or any S3-compatible store (decision 8). */
export class S3Store implements ObjectStore {
  readonly name = 's3' as const;
  private readonly client: S3Client;
  constructor(private readonly bucket: string, opts: { endpoint?: string; region: string; accessKeyId?: string; secretAccessKey?: string; forcePathStyle: boolean }, private readonly createBucket: boolean) {
    this.client = new S3Client({
      region: opts.region,
      endpoint: opts.endpoint || undefined,
      forcePathStyle: opts.forcePathStyle,
      // Checksums only where S3 requires them: MinIO and other S3-compatible stores do not all accept the newer defaults.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      credentials: opts.accessKeyId && opts.secretAccessKey ? { accessKeyId: opts.accessKeyId, secretAccessKey: opts.secretAccessKey } : undefined,
    });
  }
  async put(key: string, body: Buffer, contentType: string, sha256: string) {
    const send = () => this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType, Metadata: { sha256 } }));
    try {
      await send();
    } catch (e) {
      // The store may have come up after the API (the bucket is created at start-up): create it now and try once more.
      if (!this.createBucket || (e as { name?: string }).name !== 'NoSuchBucket') throw e;
      await this.ready();
      await send();
    }
  }
  async get(key: string) {
    const out = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    return Buffer.from(await out.Body!.transformToByteArray());
  }
  async ready() {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch (e) {
      if (!this.createBucket) throw e;
      await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
    }
  }
}

/**
 * The document store. STORAGE_DRIVER=s3 uses S3_BUCKET (and S3_ENDPOINT, S3_REGION, S3_ACCESS_KEY_ID,
 * S3_SECRET_ACCESS_KEY, S3_FORCE_PATH_STYLE for MinIO); local keeps files under STORAGE_LOCAL_DIR.
 */
@Injectable()
export class StorageService implements OnModuleInit {
  private readonly log = new Logger(StorageService.name);
  private store: ObjectStore;

  constructor() {
    this.store = StorageService.fromEnv();
  }

  static fromEnv(env = process.env): ObjectStore {
    const driver = (env.STORAGE_DRIVER ?? 'local').toLowerCase();
    if (driver === 's3') {
      if (!env.S3_BUCKET) throw new Error('STORAGE_DRIVER=s3 needs S3_BUCKET');
      return new S3Store(env.S3_BUCKET, {
        endpoint: env.S3_ENDPOINT, region: env.S3_REGION ?? 'us-east-1', accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY,
        forcePathStyle: (env.S3_FORCE_PATH_STYLE ?? (env.S3_ENDPOINT ? 'true' : 'false')) === 'true',
      }, env.S3_CREATE_BUCKET === 'true');
    }
    if (driver !== 'local') throw new Error(`Unknown STORAGE_DRIVER ${driver} (local or s3)`);
    if (env.NODE_ENV === 'production' && env.STORAGE_ALLOW_LOCAL !== 'true') throw new Error('Production needs STORAGE_DRIVER=s3 (MinIO or another S3 store) for supporting documents');
    return new LocalStore(env.STORAGE_LOCAL_DIR ?? join(process.cwd(), 'var', 'documents'));
  }

  async onModuleInit() {
    try {
      await this.store.ready();
    } catch (e) {
      // Not fatal at start-up: uploads fail with a clear error until the store is reachable.
      this.log.error(`Document store (${this.store.name}) is not ready: ${(e as Error).message}`);
    }
  }

  get driver() {
    return this.store.name;
  }

  /** For tests: swap the store. */
  use(s: ObjectStore) {
    this.store = s;
  }

  put(key: string, body: Buffer, contentType: string, sha256: string) {
    return this.store.put(key, body, contentType, sha256);
  }

  get(key: string) {
    return this.store.get(key);
  }
}
