// Types that mirror the backend's JSON. Money is integer cents, dates are
// 'YYYY-MM-DD' strings, months are 'YYYY-MM' (or the first of the month).

export const CLEARED_STATUS = [
  "all",
  "uncleared",
  "cleared",
  "reconciled",
] as const;
export type ClearedStatus = (typeof CLEARED_STATUS)[number];
export const ClearedStatusLabels: Record<ClearedStatus, string> = {
  all: "All",
  uncleared: "Uncleared",
  cleared: "Cleared",
  reconciled: "Reconciled",
};

export const TXN_KIND = [
  "normal",
  "deposit",
  "transfer",
  "envelope_move",
] as const;
export type TxnKind = (typeof TXN_KIND)[number];
export const TxnKindLabels: Record<TxnKind, string> = {
  normal: "Normal",
  deposit: "Deposit",
  transfer: "Reconciled",
  envelope_move: "Envelope Move",
};

// ---- Query -----------------------------------------------------------------
export const DATE_RANGES = [
  "date-all",
  "date-this-month",
  "date-last-month",
  "date-last-30",
  "date-last-60",
  "date-last-90",
  "date-last-12-month",
  "date-this-quarter",
  "date-last-quarter",
  "date-this-year",
  "date-last-year",
] as const;

export type DateRange = (typeof DATE_RANGES)[number];

export const DATE_RANGE_LABELS: Record<DateRange, string> = {
  "date-all": "All time",
  "date-this-month": "This month",
  "date-last-month": "Last month",
  "date-last-30": "Last 30 days",
  "date-last-60": "Last 60 days",
  "date-last-90": "Last 90 days",
  "date-last-12-month": "Last 12 months",
  "date-this-quarter": "This quarter",
  "date-last-quarter": "Last quarter",
  "date-this-year": "This year",
  "date-last-year": "Last year",
};

// ---- Accounts --------------------------------------------------------------

export type AccountType =
  | "checking"
  | "savings"
  | "credit_card"
  | "cash"
  | "loan"
  | "other";

export const ACCOUNT_TYPES: readonly { value: AccountType; label: string }[] = [
  { value: "checking", label: "Checking" },
  { value: "savings", label: "Savings" },
  { value: "credit_card", label: "Credit card" },
  { value: "cash", label: "Cash" },
  { value: "loan", label: "Loan" },
  { value: "other", label: "Other" },
];

export interface Account {
  id: number;
  name: string;
  type: AccountType;
  openingBalanceCents: number;
  balanceCents: number;
  isClosed: boolean;
  createdAt: string;
}

export interface NewAccount {
  name: string;
  type: AccountType;
  openingBalanceCents?: number;
}

export interface AccountPatch {
  name?: string;
  type?: AccountType;
  openingBalanceCents?: number;
}

// ---- Categories ------------------------------------------------------------

export interface Category {
  id: number;
  name: string;
  isActive: boolean;
  balanceCents: number;
}

export interface DeactivationResult {
  category: Category;
  removedFromMonths: string[];
}

// ---- Monthly plans and funding --------------------------------------------

export interface PlanItem {
  categoryId: number;
  name: string;
  budgetCents: number;
  isMisc: boolean;
  sortOrder: number;
}

export interface MonthPlan {
  month: string;
  exists: boolean;
  items: PlanItem[];
  totalBudgetCents: number;
  depositCount: number;
}

export interface PlanItemInput {
  categoryId: number;
  budgetCents?: number;
  isMisc?: boolean;
  sortOrder?: number;
}

export interface SavePlanInput {
  items: PlanItemInput[];
  applyForward?: boolean;
  through?: string;
}

export interface RemovedWithBalance {
  categoryId: number;
  name: string;
  balanceCents: number;
}

export interface SavePlanResult {
  plan: MonthPlan;
  monthsUpdated: number;
  removedWithBalance: RemovedWithBalance[];
}

export interface PlannedMonth {
  month: string;
  categoryCount: number;
  totalBudgetCents: number;
}

export interface MonthFundingRow {
  categoryId: number;
  name: string;
  isMisc: boolean;
  sortOrder: number;
  budgetCents: number;
  fundedCents: number;
  remainingCents: number;
}

// ---- Deposits --------------------------------------------------------------

export interface DepositSplit {
  categoryId: number;
  categoryName: string;
  amountCents: number;
}

export interface Deposit {
  id: number;
  accountId: number;
  txnDate: string;
  payee: string | null;
  memo: string | null;
  checkNumber: string | null;
  totalCents: number;
  cleared: ClearedStatus;
  importKey: string | null;
  splits: DepositSplit[];
}

export interface NewDeposit {
  accountId: number;
  txnDate: string;
  amountCents: number;
  payee?: string | null;
  memo?: string | null;
  checkNumber?: string | null;
  cleared?: ClearedStatus;
  importKey?: string | null;
}

export interface DepositPatch {
  accountId?: number;
  txnDate?: string;
  amountCents?: number;
  payee?: string | null;
  memo?: string | null;
  checkNumber?: string | null;
  cleared?: ClearedStatus;
}

// ---- Purchases and refunds -------------------------------------------------

export interface PurchaseSplitInput {
  categoryId: number;
  amountCents: number;
  memo?: string | null;
}

export interface PurchaseSplit {
  categoryId: number;
  categoryName: string;
  amountCents: number;
  memo: string | null;
}

export interface Purchase {
  id: number;
  accountId: number;
  txnDate: string;
  payee: string | null;
  memo: string | null;
  checkNumber: string | null;
  totalCents: number;
  cleared: ClearedStatus;
  importKey: string | null;
  splits: PurchaseSplit[];
}

export interface NewPurchase {
  accountId: number;
  txnDate: string;
  amountCents: number; // negative = purchase, positive = refund
  categoryId?: number;
  splits?: PurchaseSplitInput[];
  payee?: string | null;
  memo?: string | null;
  checkNumber?: string | null;
  cleared?: ClearedStatus;
  importKey?: string | null;
}

export interface PurchasePatch {
  accountId?: number;
  txnDate?: string;
  amountCents?: number;
  categoryId?: number;
  splits?: PurchaseSplitInput[];
  payee?: string | null;
  memo?: string | null;
  checkNumber?: string | null;
  cleared?: ClearedStatus;
}

// ---- Transfers -------------------------------------------------------------

export interface TransferSide {
  transactionId: number;
  accountId: number;
  cleared: ClearedStatus;
}

export interface Transfer {
  transferId: string;
  txnDate: string;
  amountCents: number;
  payee: string | null;
  memo: string | null;
  from: TransferSide;
  to: TransferSide;
}

export interface NewTransfer {
  fromAccountId: number;
  toAccountId: number;
  txnDate: string;
  amountCents: number;
  payee?: string | null;
  memo?: string | null;
  cleared?: ClearedStatus;
}

export interface TransferPatch {
  fromAccountId?: number;
  toAccountId?: number;
  txnDate?: string;
  amountCents?: number;
  payee?: string | null;
  memo?: string | null;
  fromCleared?: ClearedStatus;
  toCleared?: ClearedStatus;
}

// ---- Envelope moves --------------------------------------------------------

export interface EnvelopeMove {
  id: number;
  txnDate: string;
  memo: string | null;
  amountCents: number;
  fromCategoryId: number;
  fromCategoryName: string;
  toCategoryId: number;
  toCategoryName: string;
}

export interface NewEnvelopeMove {
  txnDate: string;
  fromCategoryId: number;
  toCategoryId: number;
  amountCents: number;
  memo?: string | null;
}

export interface EnvelopeMovePatch {
  txnDate?: string;
  fromCategoryId?: number;
  toCategoryId?: number;
  amountCents?: number;
  memo?: string | null;
}

// ---- Register --------------------------------------------------------------

export interface RegisterCategory {
  categoryId: number;
  name: string;
  amountCents: number;
  memo: string | null;
}

export interface RegisterEntry {
  id: number;
  kind: TxnKind;
  accountId: number | null;
  accountName: string | null;
  txnDate: string;
  payee: string | null;
  memo: string | null;
  checkNumber: string | null;
  totalCents: number;
  /** Account balance after this entry. Null unless the request was for a single account. */
  balanceCents: number | null;
  cleared: ClearedStatus;
  transferId: string | null;
  transferAccountName: string | null;
  categories: RegisterCategory[];
}

export interface RegisterQuery {
  accountId?: number;
  range?: DateRange;
  kind?: TxnKind;
  /** 'asc' = oldest first (like Quicken); 'desc' = newest first (the default). */
  order?: "asc" | "desc";
  limit?: number;
  offset?: number;
}

export interface DeleteResult {
  deleted: true;
  id?: number;
  transferId?: string;
}
