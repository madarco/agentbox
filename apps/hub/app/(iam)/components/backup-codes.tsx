'use client';

// Backup codes, shown once: each signs you in once if you lose your phone.

import { Button } from '@/components/ui/button';
import { CopyButton } from './ui';

export function BackupCodesPanel({ codes }: { codes: string[] }) {
  const text = codes.join('\n');
  const download = () => {
    const url = URL.createObjectURL(new Blob([`${text}\n`], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'agentbox-hub-backup-codes.txt';
    a.click();
    URL.revokeObjectURL(url);
  };
  return (
    <div className="flex flex-col gap-3">
      <div className="text-[13px] text-muted-foreground">
        Save these somewhere safe. Each one signs you in once if you lose your authenticator app.
        You won’t see them again.
      </div>
      <ul
        aria-label="Backup codes"
        className="grid grid-cols-2 gap-x-6 gap-y-1 rounded-lg border border-border bg-background p-3 font-mono text-[13px] max-sm:grid-cols-1"
      >
        {codes.map((c) => (
          <li key={c}>{c}</li>
        ))}
      </ul>
      <div className="flex gap-2">
        <CopyButton text={text} label="Copy codes" />
        <Button type="button" size="sm" variant="outline" onClick={download}>
          Download codes
        </Button>
      </div>
    </div>
  );
}
