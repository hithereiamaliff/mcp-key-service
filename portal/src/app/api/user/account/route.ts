import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest } from '@/lib/auth';
import { backendFetch } from '@/lib/api-client';

// GET /api/user/account — whether the account can be deleted now
export async function GET(req: NextRequest) {
  const auth = await authenticateRequest(req);
  if (auth.error) return auth.error;

  const token = req.headers.get('authorization')!.slice(7);
  const res = await backendFetch('/api/user/account', {
    method: 'GET',
    headers: { 'Authorization': `Bearer ${token}` },
  });
  const data = await res.json();
  return NextResponse.json(data, { status: res.status });
}

// DELETE /api/user/account — delete the account (needs { confirm: "DELETE" } and a fresh sign-in)
export async function DELETE(req: NextRequest) {
  const auth = await authenticateRequest(req);
  if (auth.error) return auth.error;

  const token = req.headers.get('authorization')!.slice(7);
  const body = await req.json().catch(() => ({}));
  const res = await backendFetch('/api/user/account', {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  return NextResponse.json(data, { status: res.status });
}
