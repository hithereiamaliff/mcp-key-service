import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest } from '@/lib/auth';
import { backendFetch } from '@/lib/api-client';

// DELETE /api/user/passkeys/:id — remove a passkey (never the account's last way to sign in)
export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticateRequest(req);
  if (auth.error) return auth.error;

  const { id } = await params;
  const token = req.headers.get('authorization')!.slice(7);
  const res = await backendFetch(`/api/user/passkeys/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${token}` },
  });
  const data = await res.json();
  return NextResponse.json(data, { status: res.status });
}
