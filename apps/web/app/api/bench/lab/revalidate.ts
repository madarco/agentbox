import { revalidatePath } from 'next/cache';

/**
 * A lab run changed: rebuild the pages that read lab data. Never /bench/users,
 * and user posts never rebuild anything (their pages change once a day).
 */
export function revalidateLab(): void {
  revalidatePath('/bench');
  revalidatePath('/bench/lab');
}
