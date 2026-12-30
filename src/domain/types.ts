export type Role = 'admin' | 'encargado' | 'apoyo';
export type ID = string;
export type Permission =
  'orders' | 'deliveries' | 'payments' | 'expenses' | 'inventory' | 'transfers' | 'shifts';
export interface Profile {
  id: ID;
  name: string;
  role: Role;
  active: boolean;
  /** El PIN asignado por un admin debe reemplazarse al entrar. Nunca contiene el PIN. */
  requiresPinChange?: boolean;
  username?: string;
  permissions?: Partial<Record<Permission, boolean>>;
}
export interface Actor extends Profile {
  branchId?: ID;
  superAdmin?: boolean;
  deviceId: ID;
  primary: boolean;
  registerAuthorizedBy?: ID;
  online: boolean;
  aal: 'aal1' | 'aal2';
  offlineAdminId?: ID;
}
export interface Flavor {
  id: ID;
  name: string;
  alcohol: boolean;
  active: boolean;
  imageId?: ID;
}
export interface Size {
  id: ID;
  name: string;
  ounces: number;
  alcoholPrice: number | null;
  plainPrice: number | null;
  cups: number;
  beers: number;
  active: boolean;
  rank: number;
}
export interface Settings {
  profitClaimsPublishedAt?: string;
  payroll?: import('./payroll.ts').Payroll;
  purchase?: import('./purchase-plan.ts').PurchaseSettings;
  operatingCutoffs?: import('./operating-day.ts').OperatingCutoff[];
  v5?: import('./v5-inventory.ts').V5InventorySettings;
  v4Enabled?: boolean;
  v4?: import('./v4-types.ts').V4Settings;
  supplies?: Record<string, { unit: string; initialized: boolean }>;
  id: ID;
  version: number;
  cashLimit: number;
  expenseLimit: number;
  expenseCategories: string[];
  courtesyQuota: number;
  requiredChangeApprovals?: 1 | 2;
  cupPackageUnits: number;
  candyPrices?: import('./additions.ts').CandyPrices;
  maxClosingBase?: number;
  closingResponseDays?: number;
  bagOunces: number;
  liquidTolerance: number | null;
  liquidBagWindow?: number;
  firstCountWarning?: number;
  firstCountGood?: number;
  syncWarningMinutes: number;
  skipOpeningCount: boolean;
  baseline: boolean;
  businessName: string;
  lastRetainedCash: number | null;
  lastCountId: ID | null;
  openingChecklist?: string[];
  closingChecklist?: string[];
  inventoryInitialized?: boolean;
  auditId?: ID;
  auditRequest?: AuditRequest;
  scheduledSurpriseAudit?: {
    id: string;
    at: string;
    by: string;
    selection: AuditSelection;
    scope?: AuditScope;
    bookedAt?: string;
  };
  nextOpeningAudit?: ScheduledOpeningAudit;
  nextClosingAudit?: ScheduledOpeningAudit;
  rehearsalBaseline?: { countId: ID; at: string; by: ID };
}
export type AuditMode = 'full' | 'cash' | 'custom';
export type AuditScope = 'default' | 'global' | 'custom';
export type AuditMoment = 'without_shift' | 'in_shift' | 'surprise' | 'next_closing' | 'next_opening';
export interface AuditSelection {
  cash: boolean;
  items: string[];
  payments: string[];
}
export interface ScheduledOpeningAudit extends AuditSelection {
  id?: ID;
  scope?: AuditScope;
  global?: boolean;
  onDate?: string;
  mode: AuditMode;
  by: ID;
  at: string;
}
export interface AuditRequest extends AuditSelection {
  id: ID;
  shiftId?: ID;
  by: ID;
  at: string;
  opening?: boolean;
  expectedCash?: number;
  expectedItems?: Record<string, number>;
  expectedPayments?: Record<string, number>;
  auditBookItems?: Record<string, number>;
  scope?: AuditScope;
  moment?: AuditMoment;
  bookedAt?: string;
  scheduleId?: ID;
  cutoffAt?: string;
  referenceCountId?: ID;
  stockEventIds?: ID[];
  openingVoidEventIds?: ID[];
  countFields?: { id: string; name: string; unit: string }[];
  tanks?: import('./v5-inventory.ts').MachineConfig[];
  openBags?: { id: ID; name: string }[];
  bagOunces?: number;
  attempts?: ID[];
}
export interface OrderLine {
  bomba?: boolean;
  candyRecipe?: Record<string, number>;
  id: ID;
  flavorId: ID;
  /** Sabores en partes iguales. Si falta, todo el vaso corresponde a flavorId. */
  flavorIds?: ID[];
  sizeId: ID;
  quantity: number;
  delivered: number;
  listPrice: number;
  unitPrice: number;
  discount: number;
  promotionId?: ID;
  couponId?: ID;
  paidSizeId?: ID;
  consumptionIds: ID[];
  recipe?: { ounces: number; cups: number; beers: number };
  appliedRules?: {
    promotion: Promotion;
    couponId?: ID;
    couponCode?: string;
    quantity: number;
    unitAmount: number;
  }[];
}
export interface Tasting {
  businessDate?: string;
  id: ID;
  flavorId: ID;
  at: string;
}
export const ORDER_NAME_MAX_LENGTH = 60;

export interface Order {
  businessDate?: string;
  candyConsumption?: Record<string, number>;
  additionConsumption?: Record<string, number>;
  addedAtClosing?: boolean;
  componentCosts?: Record<string, number | null>;
  cashHandoff?: 'draft' | 'sent';
  additions?: import('./additions.ts').CandyAddition[];
  id: ID;
  number: string;
  customerName?: string;
  shiftId: ID;
  sellerId: ID;
  cashierId?: ID;
  carriedCouponFromId?: ID;
  lines: OrderLine[];
  tastings: Tasting[];
  status: 'open' | 'paid' | 'void_requested' | 'voided' | 'unpaid_incident' | 'tasting_only' | 'cancelled';
  createdAt: string;
  paidAt?: string;
  total: number;
  version: number;
  origin: 'app' | 'paper';
  originalAt?: string;
  paperFolio?: string;
  evidenceId?: ID;
  replacesId?: ID;
  paymentCredit?: number;
  paymentTransferFromId?: ID;
  inventoryTransferred?: boolean;
  voidInventoryRestoredAt?: string;
  couponCode?: string;
  resolvedAt?: string;
}
export interface Payment {
  businessDate?: string;
  id: ID;
  orderId: ID;
  shiftId: ID;
  cashierId: ID;
  amount: number;
  type: 'cash' | 'refund';
  /** Medio de pago; si falta es efectivo (registros anteriores a las transferencias). */
  method?: PaymentMethod;
  /** Cuenta que recibió o devolvió una transferencia. */
  accountId?: ID;
  /** Número de comprobante opcional de la transferencia. */
  reference?: string;
  at: string;
  eventId: ID;
  /** Entradas compensatorias conservan intacto el recaudo original. */
  reversesId?: ID;
  correctsId?: ID;
}
export type PaymentMethod = 'cash' | 'transfer';
export interface Delivery {
  id: ID;
  orderId: ID;
  lineId: ID;
  quantity: number;
  by: ID;
  at: string;
  eventId: ID;
}
export interface StockMovement {
  adjustmentId?: ID;
  openingId?: ID;
  recordedAt?: string;
  soldPortions?: number;
  id: ID;
  article: string;
  quantity: number;
  reason: string;
  referenceId: ID;
  at: string;
  by: ID;
  eventId: ID;
}
export interface BlindOpening {
  reviewReason?: 'second' | 'differences' | 'audit';
  scheduledAuditReviewId?: ID;
  selection?: AuditSelection;
  depth?: 'simple' | 'deep';
  items?: string[];
  status: 'pending' | 'recount' | 'review' | 'audit' | 'matched' | 'authorized' | 'reviewed';
  countIds?: ID[];
  audit?: { id: ID; cash: boolean; items: string[]; by?: ID; at?: string };
  auditCountIds?: ID[];
  review?: { by: ID; at: string; notes?: string; countId?: ID };
}
export interface BlindClosing {
  status: 'recount' | 'review' | 'matched' | 'ready';
  requiresRecount?: true;
  countIds?: ID[];
}
export type ClosingCountMode = 'cash' | 'simple' | 'full';

/** Un turno de la programación publicada, tal como estaba cuando un admin autorizó una apertura. */
export interface ApprovedPlan {
  personId: ID;
  date: string;
  kind: 'morning' | 'night';
  /** Inicio y fin del turno programado (ISO). */
  start: string;
  end: string;
  amount: number;
}
export interface Shift {
  operationalCutoffMinutes?: number;
  operationalExpiresAt?: string;
  businessDate?: string;
  cashReturnAllowance?: number;
  v5GlobalCountIds?: ID[];
  v5GlobalStatus?: 'due' | 'counting' | 'review' | 'approved';
  v5GlobalRequestId?: ID;
  handoffDifferences?: Record<ID, number>;
  cashCorrections?: {
    eventId: ID;
    at: string;
    by: ID;
    orderId?: ID;
    expenseId?: ID;
    label?: string;
    expected: number;
    difference: number;
  }[];
  v4ClosingStarted?: boolean;
  v4EmployeeAdjusted?: boolean;
  v4Reviews?: import('./v4-types.ts').ClosingProposal[];
  closingCountMode?: ClosingCountMode;
  closingSupplies?: string[];
  visibleClosing?: boolean;
  reconcileClosingId?: ID;
  previousRegisterShiftId?: ID;
  id: ID;
  cashierId: ID;
  deviceId: ID;
  status: 'requested' | 'open' | 'closed' | 'provisional' | 'rejected';
  rejectionNotes?: string;
  /** Un admin anuló el turno antes de que tuviera ventas o movimientos. */
  cancellation?: { at: string; by: ID; notes: string; wasOpen: boolean; countIds: ID[] };
  /** Un admin tomó el cierre porque el cajero del turno no está. Desde ahí solo ese admin maneja la caja. */
  absentClosing?: { at: string; by: ID; notes: string; countedBy: string };
  requestedAt: string;
  openedAt?: string;
  /**
   * Abrió su turno programado (semana publicada): el turno es del día programado. Si no tiene
   * `authorizedBy`, abrió sin esperar a un admin.
   */
  scheduledOpening?: { date: string; plan: string };
  /**
   * Un admin autorizó la apertura de alguien que no estaba programado a esa hora (semana publicada).
   * La programación no cambia: la liquidación paga a quien abrió y no pide nota, mientras lo
   * programado y los valores sigan como estaban al autorizar.
   */
  unscheduledApproval?: {
    by: ID;
    at: string;
    /** Lo programado a esa hora al autorizar: turno, titular y valor. Si cambia, se pide revisión. */
    planned: ApprovedPlan[];
    /** El turno que el aviso dijo que cubre sin nota. Sin él (relevo o cobertura parcial), pide nota. */
    covers?: ApprovedPlan;
    /** El turno extra que se sugería al autorizar, por si no había nadie programado. */
    extra: { kind: 'morning' | 'night'; amount: number };
  };
  authorizedBy?: ID;
  openingAuthorization?: {
    mode: 'automatic' | 'admin' | 'contingency';
    at: string;
    by?: ID;
    reason: 'first' | 'second' | 'differences' | 'audit' | 'contingency';
    notes?: string;
    inventoryAdjustments?: Record<string, number>;
  };
  openingInventoryReview?: { by: ID; at: string; notes?: string; items: Record<string, number> };
  base: number;
  openingSkipped: boolean;
  openingCountId?: ID;
  closingCountId?: ID;
  blindOpening?: BlindOpening;
  blindClosing?: BlindClosing;
  closingFlow?: {
    versions: {
      at: string;
      countId: ID;
      retained: number;
      sent: number;
      transferId?: ID;
      notes?: string;
      payments?: { cash: number; transfer: number; byAccount: Record<ID, number> };
    }[];
    returned?: { at: string; by: ID; notes: string };
    returns?: { at: string; by: ID; notes: string }[];
    response?: { at: string; by: ID; outcome: 'accepted' | 'disagreed' | 'unanswered'; notes: string };
    responseDueAt?: string;
  };
  retained?: number;
  remittance?: number;
  closedAt?: string;
  offlineAuthorizedBy?: ID;
  /** Cuentas usadas en el turno, también en la vista de caja sin importes esperados. */
  paymentAccountIds?: ID[];
  /** Retira el cierre de la revisión habitual sin alterar los hechos del turno. */
  closingArchive?: {
    at: string;
    by: ID;
    notes: string;
    replacementCountId: ID;
  };
  closingReview?: {
    posteriorReview?: boolean;
    status: 'pending' | 'returned' | 'approved';
    countId?: ID;
    by?: ID;
    at?: string;
    notes?: string;
    automatic?: boolean;
    inventoryAdjustments?: Record<string, number>;
    employeeCharge?: number;
    inventoryVerification?: { status: 'pending' | 'verified'; countId?: ID };
    openingChecks?: {
      countId: ID;
      differences: Record<string, number>;
      cash?: number;
      lossLinks?: { requestId: ID; quantity: number }[];
    }[];
    handoffDifferences?: Record<ID, number>;
    recoveries?: { id: ID; amount: number; paidOn: string; at: string; by: ID }[];
  };
  operationsReview?: {
    verifiedTransfers?: Record<ID, { by: ID; at: string; missing?: boolean; notes?: string }>;
    countResolutions?: Record<ID, { notes: string; at: string; by: ID }>;
    camera?: { at: string; notes: string; by: ID };
    openingResolution?: { notes: string; at: string; by: ID };
    openingDifferences?: {
      countId: ID;
      items: Record<string, { difference: number; lastFullCountAt?: string }>;
    };
    resolution?: { outcome: 'shortage' | 'surplus' | 'matched'; notes: string; at: string; by: ID };
  };
}
export interface Count {
  /** Daños del turno pendientes al contar el cierre: el conteo los da por explicados (principio 3). */
  explainedDamage?: Record<ID, Record<string, number>>;
  /** Anulaciones pendientes: lo entregado que el conteo esperaba encontrar en el local (pending-void.ts). */
  explainedVoids?: Record<ID, Record<string, number>>;
  /** Anulaciones pendientes: los comprobantes de transferencia que el cierre no esperaba (pending-void.ts). */
  voidTransfers?: Record<ID, Record<string, number>>;
  openingVoidEventIds?: ID[];
  businessDate?: string;
  tankReadings?: import('./tank-levels.ts').TankReading[];
  supplyObservations?: Record<string, import('./supply-consumption.ts').SupplyObservation>;
  morningReadings?: {
    tanks: import('./tank-levels.ts').TankReading[];
    openBagLevels: Record<string, number>;
    openBagOunces?: Record<string, number>;
  };
  openBagLevels?: Record<string, number>;
  machineCapacities?: Record<string, number>;
  globalBatchId?: ID;
  additionRecipes?: Record<string, Record<string, number>>;
  additionPrices?: import('./additions.ts').CandyPrices;
  global?: boolean;
  machineLevels?: Record<string, number>;
  approvedBy?: ID;
  approvedAt?: string;
  candyRecipes?: Record<string, Record<string, number>>;
  id: ID;
  kind: 'opening' | 'closing' | 'audit' | 'receipt';
  shiftId?: ID;
  by: ID;
  at: string;
  blindAttempt?: 1 | 2;
  visibleClosing?: boolean;
  blindHandoff?: boolean;
  cash?: number;
  items: Record<string, number>;
  expectedCash?: number;
  expectedItems?: Record<string, number>;
  difference?: number;
  differences?: Record<string, number>;
  /** Importes verificados por medio/cuenta, separados del efectivo físico. */
  payments?: Record<string, number>;
  paymentLabels?: Record<string, string>;
  expectedPayments?: Record<string, number>;
  paymentDifferences?: Record<string, number>;
  inventoryDifferences?: Record<
    string,
    {
      quantity: number;
      unitCost: number;
      saleValue: number;
      compensation?: { countId: ID; quantity: number }[];
    }
  >;
  retained?: number;
  notes: string;
  checklist?: { task: string; done: boolean }[];
  auditId?: ID;
  requestedBy?: ID;
  requestedAt?: string;
  auditMoment?: AuditMoment;
  auditScope?: AuditScope;
  auditScheduleId?: ID;
  auditReferenceCountId?: ID;
  auditBookItems?: Record<string, number>;
  itemLabels?: Record<string, string>;
  revisesId?: ID;
  cutoffAt?: string;
  receivedAt?: string;
  /** Eventos en el límite del corte; evita ambigüedad cuando comparten la misma hora. */
  stockEventIds?: ID[];
}
export interface ClosingPreview {
  expectedCash: number;
  expectedItems: Record<string, number>;
  expectedPayments: Record<string, number>;
  paymentLabels: Record<string, string>;
}
export interface BlindClosingPreview {
  items: { id: string; name: string }[];
  accounts: { id: string; name: string; amount: number }[];
  auditCount?: { cash?: number; items: Record<string, number> };
  recount?: {
    preview: VisibleClosingPreview;
    cash?: number;
    items: Record<string, number>;
    notes?: string;
  };
}
export interface VisibleClosingPreview extends ClosingPreview {
  cashFlow: { base: number; sales: number; expenses: number; voids: number; transfers: number };
  cups: Record<
    string,
    { initial: number; packages: number; sold: number; damage: number; voids: number; other: number }
  >;
  movements: { id: ID; at: string; label: string }[];
}
export interface ShipmentLine {
  article: string;
  quantity: number;
  unitCost: number;
  lineAmount?: number;
}
export interface Shipment {
  businessDate?: string;
  correctionVersion?: number;
  directPurchase?: boolean;
  inventoryReplaced?: boolean;
  pendingAfterCorrection?: Record<string, number>;
  confirmedReceiptAdditions?: { article: string; quantity: number; at: string }[];
  id: ID;
  by: ID;
  from: 'Medellín' | 'Tarazá';
  supplier: string;
  supplierId?: ID;
  description?: string;
  items: ShipmentLine[];
  expenseId?: ID;
  evidenceId?: ID;
  at: string;
  status: 'in_transit' | 'partial' | 'received' | 'voided';
  notes: string;
}
export interface Receipt {
  autoReviewed?: { at: string; notes: string };
  deviceId?: ID;
  recordedAt?: string;
  immediate?: boolean;
  v4?: boolean;
  missing?: Record<string, 'later' | 'lost'>;
  photos?: Record<string, ID[]>;
  reviewed?: Record<string, { by: ID; at: string; good: number; notes: string }>;
  id: ID;
  shipmentId: ID;
  by: ID;
  at: string;
  items: Record<string, number>;
  damaged: Record<string, number>;
  expected?: Record<string, number>;
  differences?: Record<string, number>;
  evidenceId: ID;
  notes: string;
}
export interface ExpenseSplit {
  classification: import('./v4-types.ts').ExpenseCategory;
  amount: number;
  notes?: string;
  shipmentIds?: ID[];
}
export interface Expense {
  payment?: {
    status: 'paid' | 'pending_confirmation' | 'unpaid';
    custodianId?: ID;
    confirmedAt?: string;
    by?: ID;
    note?: string;
  };
  payroll?: import('./payroll.ts').PayrollPayment;
  splits?: ExpenseSplit[];
  decidedAt?: string;
  correctionVersion?: number;
  cashAt?: string;
  businessDate?: string;
  classification?: import('./v4-types.ts').ExpenseCategory;
  shipmentIds?: ID[];
  id: ID;
  by: ID;
  at: string;
  category: string;
  amount: number;
  source: 'cash' | 'treasury' | 'personal';
  locationId?: ID;
  supplier: string;
  supplierId?: ID;
  description?: string;
  notes: string;
  evidenceId?: ID;
  shiftId?: ID;
  status: 'pending' | 'approved' | 'rejected' | 'voided';
  approvedBy?: ID;
  shipmentId?: ID;
}
export interface MoneyLocation {
  id: ID;
  name: string;
  type: 'treasury' | 'bank';
  custodianId: ID;
  bank?: string;
  account?: string;
  active: boolean;
  openingBalance?: number;
  /** La cuenta recibe transferencias de clientes por ventas (Nequi, Daviplata, banco). */
  receivesSales?: boolean;
}
export interface Transfer {
  id: ID;
  by: ID;
  recipientId: ID;
  from: string;
  to: ID;
  amount: number;
  status: 'requested' | 'in_transit' | 'confirmed' | 'disputed' | 'cancelled';
  at: string;
  executedAt?: string;
  executedBy?: ID;
  cancellation?: {
    at: string;
    by?: ID;
    notes: string;
    originalExecutedAt?: string;
    returnTo?: string;
    appliedToShiftId?: ID;
  };
  confirmedAt?: string;
  confirmedBy?: ID;
  receivedAmount?: number;
  receiptCorrection?: { previousAmount: number; at: string; notes: string };
  blindReceipt?: boolean;
  evidenceId?: ID;
  notes: string;
  shiftId?: ID;
  executionShiftId?: ID;
  type: 'transfer' | 'reimbursement' | 'profit';
  votes: ID[];
  expenseId?: ID;
  profitShare?: {
    requestId: ID;
    period: string;
    approvals: { by: ID; at: string }[];
    correctsId?: ID;
    returnsFunds?: boolean;
    deliveryNote?: string;
    claimFrom?: string;
    legacyClaim?: boolean;
    claim?: {
      by: ID;
      at: string;
      notes: string;
      resolution?: {
        by: ID;
        at: string;
        cancelled: boolean;
        notes: string;
        reversalId?: ID;
        destinationId?: ID;
        reconcilesDeliveryId?: ID;
      };
    };
    replacesAttemptId?: ID;
  };
  profitReversal?: { transferId: ID; returnsFunds: boolean };
}
export type PromoEffect = 'fixed' | 'upgrade' | 'nxm' | 'free';
export interface Promotion {
  versus?: { a: ID; b: ID };
  shareText?: string;
  customerMessage?: string;
  checkoutText?: string;
  limitedSchedule?: boolean;
  id: ID;
  name: string;
  effect: PromoEffect;
  delivery: 'schedule' | 'coupon';
  sizeIds: ID[];
  flavorIds: ID[];
  alcohol: 'all' | 'yes' | 'no';
  /** Beneficio fijo creado junto con un único código de cortesía. */
  courtesyOnly?: boolean;
  allowMixed?: boolean;
  fixedPrice?: number;
  steps?: number;
  take?: number;
  pay?: number;
  startsAt: string;
  endsAt: string;
  days: number[];
  startTime: string;
  endTime: string;
  maxRedemptions: number | null;
  redemptions: number;
  active: boolean;
  version: number;
  by: ID;
  at: string;
  /** Ausente conserva la acumulación histórica entre productos distintos. */
  stackable?: boolean;
}
export interface Coupon {
  businessDate?: string;
  id: ID;
  code: string;
  promotionId: ID;
  issuedBy: ID;
  issuedAt: string;
  expiresAt: string;
  status: 'issued' | 'redeemed' | 'cancelled';
  orderId?: ID;
  redeemedAt?: string;
  courtesy: boolean;
  excessApprovedBy?: ID;
  /** Condiciones entregadas al cliente, independientes de futuras ediciones. */
  benefit?: Promotion;
}
export interface GlobalAuditReview {
  adjustInventory: boolean;
  items: Record<string, number>;
  cash?: number;
}
export interface Request {
  globalAuditReview?: GlobalAuditReview;
  supplySurplus?: { article: string; quantity: number; recountAt?: string; corrected?: number };
  openingVoid?: { kind: OpeningKind; openingId: ID; reason: string; notes?: string };
  businessDate?: string;
  reportedLoss?: import('./reported-loss.ts').ReportedLoss;
  resolutionAction?: 'reregister' | 'discard' | 'linked' | 'matched';
  voidReason?: string;
  merma?: import('./v4-types.ts').Merma;
  liquidAlert?: {
    openingIds?: ID[];
    voidResolved?: boolean;
    flavorId: ID;
    kind: 'unregistered_bag' | 'impossible_content' | 'early_bag' | 'unexplained_week';
    cycleId: ID;
    estimatedOunces: number;
    resolvedAt?: string;
    resolvedBy?: ID;
    reading?: import('./liquid-alerts.ts').LiquidAlertReading;
  };
  id: ID;
  type:
    | 'opening_void'
    | 'sync'
    | 'void'
    | 'damage'
    | 'difference'
    | 'unpaid'
    | 'courtesy_excess'
    | 'change'
    | 'payment_change'
    | 'shift_explanation';
  by: ID;
  at: string;
  status: 'pending' | 'approved' | 'rejected';
  referenceId?: ID;
  article?: string;
  quantity?: number;
  notes: string;
  evidenceId?: ID;
  reviewedBy?: ID;
  reviewedAt?: string;
  /** Retirada por quien la pidió (AC-10): se guarda como rechazada, con el mismo efecto. */
  withdrawnAt?: string;
  amount?: number;
  diagnosis?: string;
  checklist?: boolean;
  originalCommand?: Command;
  resolutionNotes?: string;
  resolutionId?: ID;
  syncDiscardedThrough?: string;
  response?: { notes: string; at: string };
  change?: ChangeProposal;
}
export interface ChangeVote {
  by: ID;
  name: string;
  at: string;
}
export interface ChangeRecord {
  expenseCorrection?: {
    operation: import('./expense-correction.ts').ExpenseCorrectionAction;
    businessDate: string;
    reason: string;
    inventoryTiming?: import('./expense-correction.ts').ExpenseInventoryTiming;
    stockAt?: string;
    compensationIds?: ID[];
  };
  kind: CommandType;
  label: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  proposedBy: ChangeVote;
  votes: ChangeVote[];
  access?: 'user' | 'device';
}
export interface ChangeProposal extends ChangeRecord {
  command: Command;
  requiredApprovals: 1 | 2;
  inventoryDelta?: Record<string, number>;
}
export interface GoalTerms {
  period: 'week' | 'month';
  startsAt: string;
  endsAt: string;
  cups: number;
  amount: number;
  repeatWeekly?: boolean;
  repeatFrom?: string;
}
export interface Goal extends GoalTerms {
  id: ID;
  by: ID;
  at: string;
  history?: { by: ID; at: string; weekFrom: string; before: GoalTerms; after: GoalTerms }[];
  archive?: { by: ID; at: string };
}
export interface ParameterVersion {
  id: ID;
  by: ID;
  at: string;
  kind: string;
  before: unknown;
  after: unknown;
  version: number;
}
export interface Audit {
  receiptReview?: { receiptId: ID; article: string; good: number; notes: string };
  purchaseDownloads?: { supplier: string; day: string; count: number }[];
  auditSchedule?: {
    moment: 'surprise' | 'next_opening' | 'next_closing';
    before?: NonNullable<State['settings'][number]['nextOpeningAudit' | 'scheduledSurpriseAudit']>;
    after?: NonNullable<State['settings'][number]['nextOpeningAudit' | 'scheduledSurpriseAudit']>;
  };
  id: ID;
  eventId: ID;
  by: ID;
  deviceId: ID;
  /** Hora con la que se registró (ver effectiveAt). */
  at: string;
  /** Hora que informó el dispositivo, solo cuando se corrigió. */
  reportedAt?: string;
  receivedAt: string;
  action: string;
  referenceId?: ID;
  detail: string;
  change?: ChangeRecord;
  inventoryAdjustment?: {
    notes: string;
    items: Record<string, number>;
    closingCountIds: ID[];
  };
}
export interface Notification {
  recipientId?: ID;
  type?: string;
  referenceId?: ID;
  messageId?: number;
  chatId?: string;
  resolved?: { by: string; at: string; eventId?: string; outcome?: string };
  id: ID;
  channel: 'gastos' | 'anulaciones' | 'mermas' | 'transferencias';
  text: string;
  at: string;
  status: 'pending' | 'sent' | 'failed';
  attempts: number;
  lastError?: string;
}
export type OpeningKind = 'bag' | 'candy' | 'package';
export interface OpeningEffect {
  eventId: ID;
  components: Record<string, number>;
  priorBags?: { id: ID; exhaustedAt?: string }[];
}
export interface OpeningVoid {
  requestId?: ID;
  reason: string;
  notes?: string;
  requestedBy?: ID;
  requestedAt?: string;
  approvedBy: ID;
  approvedAt: string;
  effectiveAt: string;
  countId?: ID;
}
export interface Package {
  recordedAt?: string;
  openingVoidChecked?: boolean;
  openingEffect?: OpeningEffect;
  openingVoid?: OpeningVoid;
  openingVoidBlock?: string;
  businessDate?: string;
  id: ID;
  voidedAt?: string;
  sizeId: ID;
  units: number;
  openedAt: string;
  shiftId?: ID;
  by: ID;
  closedAt?: string;
  priorDifference?: number;
}
export interface Bag {
  openingVoidChecked?: boolean;
  openingEffect?: OpeningEffect;
  openingVoid?: OpeningVoid;
  openingVoidBlock?: string;
  businessDate?: string;
  tankReading?: import('./tank-levels.ts').TankReading;
  levelBefore?: 'below_minimum' | 'above_minimum' | 'near_half' | 'unknown';
  /** E1-06: respuesta a "¿La bolsa anterior quedó vacía?". Solo es un dato; no cambia ningún cálculo. */
  previousBagEmpty?: boolean;
  source?: 'manual' | 'count';
  candyLot?: { candyId: string; presentationId: string; unitCost: number; sold?: number; loss?: number };
  id: ID;
  voidedAt?: string;
  flavorId: ID;
  ounces: number;
  openedAt: string;
  shiftId?: ID;
  by: ID;
  exhaustedAt?: string;
}
export interface Attachment {
  expiredAt?: string;
  id: ID;
  by: ID;
  mime: string;
  size: number;
  name: string;
  createdAt: string;
  status: 'pending' | 'uploaded' | 'expired';
  path?: string;
  sha256?: string;
}
export interface Outage {
  id: ID;
  deviceId: ID;
  from: string;
  until?: string;
}
export interface State {
  merchandiseArrivals?: { id: ID; at: string; items: Record<string, number> }[];
  ownPayrollSchedule?: import('./payroll.ts').OwnPayrollSchedule;
  transferDestinations?: { id: ID; name: string; custodian?: string; needsEvidence: boolean }[];
  ownTurnSummary?: {
    shiftId: ID;
    sizes: { name: string; quantity: number }[];
    payments: { name: string; amount: number }[];
    transferAccounts?: { name: string; amount: number }[];
    cards?: { id: string; name: string; amount: number; count: number; confirmed: number }[];
    expectedCash?: number;
    expenses: number;
    pendingCashExpenses?: { count: number; amount: number };
    handoffs: {
      id: ID;
      locationId: ID;
      destination: string;
      custodian?: string;
      amount: number;
      status: Transfer['status'];
    }[];
  }[];
  ownPaymentChanges?: (Pick<Request, 'id' | 'status' | 'notes' | 'resolutionNotes' | 'withdrawnAt'> & {
    at?: string;
    orderNumber?: string;
    /** El cajero aún puede retirarla (AC-10). */
    withdrawable?: boolean;
  })[];
  ownRequests?: (Pick<
    Request,
    'id' | 'type' | 'at' | 'status' | 'notes' | 'resolutionNotes' | 'withdrawnAt'
  > & {
    withdrawable?: boolean;
  })[];
  cashHandoffs?: (Pick<Transfer, 'id' | 'to' | 'amount' | 'status' | 'notes'> & { at?: string })[];
  cashProfitShares?: {
    id: ID;
    recipientId: ID;
    recipientName?: string;
    period: string;
    amount: number;
    returnsFunds?: boolean;
  }[];
  registerClosingPending?: boolean;
  sharedShift?: {
    id: ID;
    blocked: boolean;
    businessDate?: string;
    operationalExpiresAt?: string;
    operationalCutoffMinutes?: number;
  };
  paymentChangeOrderIds?: ID[];
  orderPaymentMethods?: Record<ID, string[]>;
  shiftReviewPrompt?: { id: ID; notes: string; at: string }[];
  resolvedSyncIds?: ID[];
  pendingSyncReviewIds?: ID[];
  /** Resumen por cuenta del turno propio en la vista del empleado. */
  transferSummary?: { name: string; amount: number }[];
  /** Proyección operativa para mostrador, sin movimientos privados de inventario. */
  cupBalances?: Record<string, number>;
  cupsNeedingPackage?: string[];
  todayCups?: import('./today.ts').TodayCups;
  /**
   * Solo servidor: historial que dexter_branch_read_staff_compact entrega ya sumado en vez de fila por
   * fila. employeeView lo usa como entrada y nunca lo copia a la vista; los admins no lo reciben.
   */
  staffHistory?: StaffHistory;
  settings: Settings[];
  flavors: Flavor[];
  sizes: Size[];
  orders: Order[];
  payments: Payment[];
  deliveries: Delivery[];
  stock: StockMovement[];
  shifts: Shift[];
  counts: Count[];
  shipments: Shipment[];
  receipts: Receipt[];
  expenses: Expense[];
  locations: MoneyLocation[];
  transfers: Transfer[];
  promotions: Promotion[];
  coupons: Coupon[];
  requests: Request[];
  goals: Goal[];
  parameters: ParameterVersion[];
  audit: Audit[];
  notifications: Notification[];
  packages: Package[];
  bags: Bag[];
  attachments: Attachment[];
  outages: Outage[];
}
/** Ver la migración 20261216150000_dexter_staff_compact_view.sql. */
export interface StaffHistory {
  /** Vasos de los movimientos que stockBalances suma siempre y que no viajan como filas. */
  cups: Record<string, number>;
  /** Vasos vendidos por día operativo y hora (24 posiciones) de los pedidos que no viajan. */
  saleCups: { day: string; hours: number[] }[];
  /** Pagos vigentes de cada turno liquidado cuyos pagos no viajan; las cuentas en orden de aparición. */
  shiftPayments: Record<ID, { cash: number; transfer: number; accounts: [ID, number][] }>;
  /** Desde un día antes de este instante viajan todos los conteos. */
  horizon?: string | null;
}
export const COLLECTIONS = [
  'settings',
  'flavors',
  'sizes',
  'orders',
  'payments',
  'deliveries',
  'stock',
  'shifts',
  'counts',
  'shipments',
  'receipts',
  'expenses',
  'locations',
  'transfers',
  'promotions',
  'coupons',
  'requests',
  'goals',
  'parameters',
  'audit',
  'notifications',
  'packages',
  'bags',
  'attachments',
  'outages',
] as const;
export type Collection = (typeof COLLECTIONS)[number];
export type CommandType =
  | 'v4'
  | 'request_payment_change'
  | 'review_shift'
  | 'answer_shift_review'
  | 'archive_rehearsal'
  | 'record_paper'
  | 'cancel_order'
  | 'report_damage'
  | 'explain_difference'
  | 'request_courtesy_excess'
  | 'refund_order'
  | 'initialize_stock'
  | 'correct_inventory'
  | 'save_flavor'
  | 'save_size'
  | 'change_access'
  | 'resolve_change'
  | 'set_approval_requirement'
  | 'configure'
  | 'request_shift'
  | 'authorize_shift'
  | 'count'
  | 'submit_blind_count'
  | 'review_blind_opening'
  | 'submit_blind_opening_audit'
  | 'submit_closing'
  | 'return_closing'
  | 'respond_closing'
  | 'approve_closing'
  | 'record_employee_recovery'
  | 'start_audit'
  | 'finish_audit'
  | 'adjust_count_inventory'
  | 'create_order'
  | 'send_order'
  | 'update_order'
  | 'taste'
  | 'update_tasting'
  | 'remove_tasting'
  | 'close_tastings'
  | 'deliver'
  | 'pay'
  | 'redeem_coupon'
  | 'request_void'
  | 'replace_order'
  | 'resolve_request'
  | 'withdraw_request'
  | 'unpaid'
  | 'create_shipment'
  | 'receive_shipment'
  | 'open_package'
  | 'open_supply'
  | 'save_supply'
  | 'open_bag'
  | 'exhaust_bag'
  | 'expense'
  | 'approve_expense'
  | 'save_location'
  | 'request_transfer'
  | 'execute_transfer'
  | 'confirm_transfer'
  | 'cancel_transfer'
  | 'approve_payout'
  | 'profit_distribution'
  | 'payroll'
  | 'save_promotion'
  | 'issue_coupon'
  | 'save_goal'
  | 'register_attachment'
  | 'outage';
export interface Command {
  id: ID;
  branchId?: ID;
  type: CommandType;
  actorId: ID;
  deviceId: ID;
  shiftId?: ID;
  at: string;
  configVersion: number;
  sequence: number;
  payload: Record<string, unknown>;
}
export interface Result {
  syncReview?: true;
  pendingSync?: boolean;
  id: ID;
  status: 'accepted' | 'review' | 'conflict';
  message: string;
  code?: string;
  /** Validación denegada antes de guardar, sin una solicitud de conciliación en el servidor. */
  finalRejection?: true;
  approvalPending?: true;
  referenceId?: ID;
  revision?: number;
  at?: string;
}
export interface Snapshot {
  branch?: import('./platform.ts').Branch;
  access?: import('./platform.ts').Access;
  state: State;
  revision: number;
  profiles: Profile[];
  devices: Device[];
  actor: Actor;
  serverAt: string;
  offlineAuthorizers?: { id: ID; name: string; salt: string; hash: string }[];
}
export interface Device {
  id: ID;
  branchId?: ID;
  userId?: ID;
  registerAuthorizedBy?: ID;
  name: string;
  active: boolean;
  primary: boolean;
  lastSeen?: string;
}
export class DomainError extends Error {
  constructor(
    message: string,
    public code = 'VALIDATION',
  ) {
    super(message);
    this.name = 'DomainError';
  }
}
