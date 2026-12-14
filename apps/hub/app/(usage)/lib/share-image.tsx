// A usage share's card as a PNG, for the Share dialog's "Copy image": the same cards
// agent-box.sh serves as link previews (@agentbox/usage-view/og), rendered here so
// nothing has to be published to get the picture.
import { ImageResponse } from 'next/og';
import type { UsageShare } from '@agentbox/usage-view';
import { OG_SIZE, OgCard, SQUARE_SIZE, SquareCard, loadShareFonts } from '@agentbox/usage-view/og';

export type CardFormat = 'wide' | 'square';

export async function renderShareCard(
  share: UsageShare,
  format: CardFormat,
): Promise<{ format: CardFormat; width: number; height: number; png: Buffer }> {
  const fonts = await loadShareFonts();
  const square = format === 'square';
  const size = square ? SQUARE_SIZE : OG_SIZE;
  const res = new ImageResponse(square ? <SquareCard share={share} /> : <OgCard share={share} />, {
    ...size,
    fonts: fonts.length ? fonts : undefined,
  });
  return { format, ...size, png: Buffer.from(await res.arrayBuffer()) };
}
