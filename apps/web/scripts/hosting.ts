// Hosting applies headers to missing URLs too. Only name hashed files emitted
// by this build, and never interpolate glob metacharacters from a filename.
export function immutableAssetHeaders(files: string[]) {
  return files
    .filter(file => /^assets\/[\w.-]+-[\w-]{8}\.[\w]+$/u.test(file))
    .sort()
    .map(file => ({
      source: `/${file}`,
      headers: [{ key: 'Cache-Control', value: 'public,max-age=31536000,immutable' }],
    }));
}
