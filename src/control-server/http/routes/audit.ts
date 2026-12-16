import { auditFilter } from '../../audit-log.js';
import { ControlError } from '../../types.js';
import { route, type Route } from './context.js';

/**
 * /api/audit: the audit log for system administrators (audit-log.ts). Pages of records with filters, and the same
 * filters as a JSON or CSV download. There is no route that changes or deletes a record.
 */
export const auditRoutes: readonly Route[] = [
  route('GET', 'audit', (c) => c.send(200, c.service.auditLog.query(auditFilter(c.query), Number(c.query.get('limit') ?? '100')))),
  route('GET', 'audit/export', (c) => {
    const format = c.query.get('format') ?? 'json';
    if (format !== 'json' && format !== 'csv') throw new ControlError('format must be json or csv.');
    const body = c.service.auditLog.export(auditFilter(c.query), format), day = new Date().toISOString().slice(0, 10);
    c.response.writeHead(200, { 'Content-Type': format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="aiws-audit-${day}.${format}"`, 'Cache-Control': 'no-store' });
    c.response.end(body);
    return true;
  }),
];
