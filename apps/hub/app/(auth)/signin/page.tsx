import { Suspense } from 'react';
import { passkeysAvailable } from '@/lib/auth-config';
import { AuthCard } from '../components/auth-card';
import { SignInForm } from './signin-form';

export const dynamic = 'force-dynamic';

export default function SignInPage() {
  return (
    <AuthCard subtitle="Sign in to continue">
      <Suspense fallback={null}>
        <SignInForm passkeys={passkeysAvailable()} />
      </Suspense>
    </AuthCard>
  );
}
