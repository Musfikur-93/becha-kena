import type { AuditTargetType } from '@becha-kena/shared';
import { Types, type ClientSession } from 'mongoose';

import { AdminAuditLog, type IAdminAuditLog } from '../models/index.js';

export interface WriteAuditLogInput {
  adminId: string | Types.ObjectId;
  action: string;
  targetType: AuditTargetType;
  targetId: string | Types.ObjectId;
  details: Record<string, unknown>;
  ipAddress?: string;
  userAgent?: string | null;
  session?: ClientSession;
}

/**
 * Sole writer to the append-only `admin_audit_logs` collection (prompt.md B18).
 */
export class AuditService {
  async log(input: WriteAuditLogInput): Promise<IAdminAuditLog> {
    const docData = {
      adminId:
        typeof input.adminId === 'string' ? new Types.ObjectId(input.adminId) : input.adminId,
      action: input.action,
      targetType: input.targetType,
      targetId:
        typeof input.targetId === 'string' ? new Types.ObjectId(input.targetId) : input.targetId,
      details: input.details,
      ipAddress: input.ipAddress ?? '127.0.0.1',
      userAgent: input.userAgent ?? null
    };

    if (input.session) {
      const [created] = await AdminAuditLog.create([docData], { session: input.session });
      if (!created) {
        throw new Error('Failed to write immutable admin audit log.');
      }
      return created;
    }

    return AdminAuditLog.create(docData);
  }
}

export const auditService = new AuditService();
