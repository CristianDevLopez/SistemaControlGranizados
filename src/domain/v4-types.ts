import type { Bag, Command, Count, ID, Order, Package, Payment, StockMovement } from './types.ts';

export interface Candy {
  active?: boolean;
  id: string;
  name: string;
  unit: 'unidades' | 'oz' | 'g';
  perBag: number;
  cost: number;
}
export interface ExpenseCategory {
  name: string;
  group: string;
  nature: 'Costo' | 'Gasto' | 'Inversión';
  active?: boolean;
  behavior: 'Fijo' | 'Variable';
  adminOnly?: boolean;
}
export interface V4Settings {
  lossTrackingFrom?: string;
  candyConvertedAt?: string;
  candies?: Candy[];
  recipes?: Record<ID, Record<string, number>>;
  additionRecipes?: Record<string, Record<string, number>>;
  candyTolerance?: number;
  lowStockDays?: number;
  lossDays?: number;
  expenseCategories?: ExpenseCategory[];
  expensesMigratedAt?: string;
  telegram?: {
    enabled?: boolean;
    mentions?: Record<string, string>;
    groups: { id: string; name: string; chatId: string }[];
    rules: Record<string, { enabled: boolean; groupId: string }>;
    dailyTime: string;
    summaryFollowsCutoff?: boolean;
  };
}
export interface Merma {
  reportedLossId?: string;
  posterior?: boolean;
  costMissing?: boolean;
  costBreakdown?: Record<
    string,
    {
      quantity: number;
      unitCost: number;
      source: 'missing' | 'estimated' | 'real';
      /** Fecha de la compra posterior que se usó como costo estimado (MR-15). */
      purchaseAt?: string;
    }
  >;
  saleBasis?: string;
  accountingAt?: string;
  discardedSurpluses?: { countId: string; by: ID; at: string }[];
  superseded?: boolean;
  type: 'Cierre' | 'Efectivo' | 'Transporte' | 'Daños' | 'Dulces' | 'Reportadas';
  article: string;
  quantity: number;
  unitCost: number;
  saleValue: number;
  shiftId?: ID;
  receiptId?: ID;
  orderId?: ID;
  paymentId?: ID;
  reason?: string;
  sourceId: ID;
  state: 'open' | 'partial' | 'reconciled' | 'lost';
  emptyCup?: boolean;
  components?: Record<string, number>;
  deductedComponents?: Record<string, number>;
  recoveries: {
    id: ID;
    by: ID;
    at: string;
    kind: string;
    quantity: number;
    amount: number;
    notes: string;
    from?: string;
  }[];
  history: { by: ID; at: string; notes: string }[];
}
export interface ClosingProposal {
  recoverable?: Record<string, boolean>;
  /** Original command retained while a closing proposal is staged without applying business data. */
  stagedCommand?: Command;
  proposedName?: string;
  turnCorrection?: {
    inventory: {
      article: string;
      before: number;
      after: number;
      todayBefore: number;
      todayAfter: number;
      covered: boolean;
    }[];
    money: { account: string; before: number; after: number }[];
    losses: { article: string; quantity: number; cost: number; saleValue: number; closed: boolean }[];
    matchedOpenings?: { article: string; quantity: number; lossId: ID }[];
  };
  appliedEmployeeCount?: boolean;
  posterior?: boolean;
  findings?: Record<string, number>;
  adjustToday?: boolean;
  evidenceId?: string;
  evidenceNotes?: string;
  reconcileTo?: Record<string, string>;
  corrections: Record<string, unknown>[];
  commandId: ID;
  openingIds: ID[];
  id: ID;
  version: number;
  by: ID;
  at: string;
  notes: string;
  status: 'pending' | 'approved' | 'rejected';
  reviewedBy?: ID;
  reviewedAt?: string;
  reviewNotes?: string;
  count: Count;
  employeeCountId: ID;
  stockIds: ID[];
  orderIds: ID[];
  paymentIds: ID[];
  before: { orders: Order[]; payments: Payment[]; stock: StockMovement[]; packages: Package[]; bags: Bag[] };
  expected: { cash: number; items: Record<string, number> };
  adjust: boolean;
}
