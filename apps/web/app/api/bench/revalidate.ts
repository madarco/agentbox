import { revalidatePath } from 'next/cache';

/** The public page is cached; any stored or deleted submission changes it. */
export function revalidateBench(): void {
  revalidatePath('/bench');
}
