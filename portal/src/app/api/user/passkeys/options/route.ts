import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest } from '@/lib/auth';
import { backendFetch } from '@/lib/api-client';

// POST /api/user/passkeys/options — add a passkey to the signed-in account (options step)
export async function POST(req: NextRequest) {
  const auth = await authenticateRequest(req);
  if (auth.error) return auth.error;

  const token = req.headers.get('authorization')!.slice(7);
  const body = await req.json().catch(() => ({}));
  const res = await backendFetch('/api/user/passkeys/options', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  return NextResponse.json(data, { status: res.status });
}
