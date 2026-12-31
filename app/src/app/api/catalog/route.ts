import type { NextRequest } from 'next/server';
import { listCatalog } from '@/lib/catalog/runtime';

export async function GET(req: NextRequest) {
  return listCatalog(req);
}
