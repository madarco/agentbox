import { ImageResponse } from 'next/og';
import { OG_SIZE, OgCard, loadShareFonts } from '@agentbox/usage-view/og';
import type { UsageShare } from '@agentbox/usage-view';

export { OG_ALT, OG_SIZE, PROVIDER } from '@agentbox/usage-view/og';

/**
 * The link-preview card of one share. A share can be deleted, and nothing purges a
 * browser, a proxy or the CDN on delete (`revalidatePath` covers Next's own cache
 * only, and the meta URL carries a `?hash`), so the card is cached briefly and only
 * by the client: a deleted share's card is gone within minutes.
 */
export async function renderShareOg(share: UsageShare): Promise<ImageResponse> {
  const fonts = await loadShareFonts();
  // Missing fonts render a fallback face: cache that even more briefly.
  const cache = fonts.length === 4 ? 'public, max-age=300' : 'public, max-age=60';
  return new ImageResponse(<OgCard share={share} />, {
    ...OG_SIZE,
    fonts: fonts.length ? fonts : undefined,
    headers: { 'Cache-Control': cache },
  });
}
