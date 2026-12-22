/** URL of a staged bot file, fingerprinted so it can be cached permanently. */
export const botAsset = (name: string) =>
  `/kingsbot/${name}?v=${process.env.NEXT_PUBLIC_BOT_VERSION}`;
