import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

let cachedClient = null;
let cachedKey = '';

function getS3Config() {
  const accessKeyId = (process.env.AWS_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = (process.env.AWS_SECRET_ACCESS_KEY || '').trim();
  const region = (process.env.AWS_REGION || 'ap-south-1').trim();
  const bucket = (process.env.AWS_S3_BUCKET || '').trim();
  const prefix = (process.env.AWS_S3_PREFIX || 'recordings').replace(/^\/+|\/+$/g, '');
  return { accessKeyId, secretAccessKey, region, bucket, prefix };
}

export function isS3Configured() {
  const { accessKeyId, secretAccessKey, region, bucket } = getS3Config();
  return Boolean(accessKeyId && secretAccessKey && region && bucket);
}

function getClient() {
  const { accessKeyId, secretAccessKey, region } = getS3Config();
  const key = `${region}:${accessKeyId}`;
  if (!cachedClient || cachedKey !== key) {
    cachedClient = new S3Client({
      region,
      credentials: { accessKeyId, secretAccessKey },
    });
    cachedKey = key;
  }
  return cachedClient;
}

export function buildRecordingKey(filename) {
  const { prefix } = getS3Config();
  const safeName = filename.replace(/^\/+/, '');
  return prefix ? `${prefix}/${safeName}` : safeName;
}

export async function uploadRecordingToS3(filename, wavBuffer) {
  if (!isS3Configured()) return null;
  const { bucket } = getS3Config();
  const key = buildRecordingKey(filename);

  await getClient().send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: wavBuffer,
      ContentType: 'audio/wav',
    })
  );
  return key;
}

export async function getRecordingSignedUrl(filename, expiresIn = 900) {
  if (!isS3Configured()) return null;
  const { bucket } = getS3Config();
  const key = buildRecordingKey(filename);
  const client = getClient();

  try {
    await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
  } catch (err) {
    if (err?.name === 'NotFound' || err?.$metadata?.httpStatusCode === 404) {
      return null;
    }
    throw err;
  }

  return getSignedUrl(
    client,
    new GetObjectCommand({ Bucket: bucket, Key: key }),
    { expiresIn }
  );
}
