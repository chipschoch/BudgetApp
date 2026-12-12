import { Component, inject, signal, computed } from "@angular/core";
import { MatDialog, MatDialogModule } from "@angular/material/dialog";
import { takeUntilDestroyed } from "@angular/core/rxjs-interop";
import { FormsModule } from "@angular/forms";
import { MatButtonModule } from "@angular/material/button";
import { MatCardModule } from "@angular/material/card";
import { MatCheckboxModule } from "@angular/material/checkbox";
import { MatFormFieldModule } from "@angular/material/form-field";
import { MatIconModule } from "@angular/material/icon";
import { MatInputModule } from "@angular/material/input";
import { MatTableModule } from "@angular/material/table";
import { ActivatedRoute } from "@angular/router";
import { firstValueFrom } from "rxjs";
import { AccountsStore } from "../../core/accounts.store";
import { ApiService } from "../../core/api.service";
import { errorMessage } from "../../core/api-error.interceptor";
import {
  ACCOUNT_TYPES,
  Account,
  Category,
  ClearedStatus,
  RegisterEntry,
  DATE_RANGES,
  DATE_RANGE_LABELS,
  CLEARED_STATUS,
  ClearedStatusLabels,
  TXN_KIND,
  TxnKindLabels,
  RegisterQuery,
} from "../../core/api.models";
import { currentMonth, monthLabel, today } from "../../core/dates";
import { formatCents, parseCents, parseDollars } from "../../core/money";
import { UiService } from "../../core/ui.service";
import { InlineEdit } from "../../shared/inline-edit";
import { SplitDialog, SplitDialogData, SplitResult } from "./split-dialog";

/**
 * The new-transaction row. `target` says what kind of transaction it becomes:
 * "c:<categoryId>" purchase/refund, "t:<accountId>" transfer, "deposit" a
 * plan-allocated deposit, "split" a purchase/refund using `splits`.
 */
interface Draft {
  date: string;
  checkNumber: string;
  payee: string;
  memo: string;
  target: string;
  payment: string;
  deposit: string;
  cleared: boolean;
  splits: SplitResult[];
}

function emptyDraft(date = today()): Draft {
  return {
    date,
    checkNumber: "",
    payee: "",
    memo: "",
    target: "",
    payment: "",
    deposit: "",
    cleared: false,
    splits: [],
  };
}

type EditField =
  | "txnDate"
  | "checkNumber"
  | "payee"
  | "memo"
  | "category"
  | "payment"
  | "deposit";

@Component({
  selector: "app-register-page",
  imports: [
    FormsModule,
    MatButtonModule,
    MatCardModule,
    MatCheckboxModule,
    MatFormFieldModule,
    MatIconModule,
    MatInputModule,
    MatTableModule,
    InlineEdit,
  ],
  templateUrl: "./register-page.html",
  styleUrls: ["./register-page.scss"],
})
export class RegisterPage {
  private readonly api = inject(ApiService);
  private readonly route = inject(ActivatedRoute);
  private readonly ui = inject(UiService);
  private readonly dialog = inject(MatDialog);
  private readonly accountsStore = inject(AccountsStore);

  // ---- Inline editing ------------------------------------------------------

  readonly categories = signal<Category[]>([]);
  readonly categoryOptions = computed(() =>
    this.categories().map((c) => ({ value: String(c.id), label: c.name })),
  );
  readonly activeCategories = computed(() =>
    this.categories().filter((c) => c.isActive),
  );
  readonly fmt = formatCents;
  readonly label = monthLabel;
  readonly allColumns = [
    "date",
    "checkNumber",
    "payee",
    "description",
    "category",
    "payment",
    "deposit",
    "balance",
    "status",
    "actions",
  ];

  // Check number only shows for checking accounts
  readonly columns = computed(() =>
    this.current()?.type === "checking"
      ? this.allColumns
      : this.allColumns.filter((c) => c != "checkNumber"),
  );
  readonly dateRangelabels = DATE_RANGE_LABELS;
  readonly dateRanges = DATE_RANGES;
  readonly clearedStatusLabels = ClearedStatusLabels;
  readonly clearedStatus = CLEARED_STATUS;
  readonly txnKindLabels = TxnKindLabels;
  readonly txnKind = TXN_KIND;

  /** Second header row: one "new-*" cell per column. */
  readonly filter = ["filters"];
  readonly newColumns = computed(() => this.columns().map((c) => `new-${c}`));

  /** Open accounts other than this one, for the new row's transfer targets. */
  readonly transferAccounts = computed(() =>
    this.accountsStore
      .accounts()
      .filter((a) => !a.isClosed && a.id !== this.accountId()),
  );
  /** New transactions can only go on an open account. */
  readonly canAdd = computed(() => {
    const a = this.current();
    return !!a && !a.isClosed;
  });
  draft: Draft = emptyDraft();
  readonly saving = signal(false);
  readonly accountId = signal(0);
  readonly account = signal<Account | null>(null);
  readonly filterStatus = signal<ClearedStatus>("all");

  /** Prefer the shared list's copy, so renames/closes in the panel show here. */
  readonly current = computed(
    () =>
      this.accountsStore.accounts().find((a) => a.id === this.accountId()) ??
      this.account(),
  );
  readonly entries = signal<RegisterEntry[]>([]);

  // Local filtering by status
  readonly filteredEntries = signal<RegisterEntry[]>([]);
  readonly month = signal(currentMonth());
  readonly allTime = signal(false);

  registerQuery!: RegisterQuery;

  constructor() {
    this.route.paramMap.pipe(takeUntilDestroyed()).subscribe((params) => {
      this.accountId.set(Number(params.get("id")));
      this.draft = emptyDraft(this.draft.date);
      void this.reload();

      const rq = localStorage.getItem("register_query");
      if (!rq) {
        this.registerQuery = {
          range: "date-this-month",
          kind: "normal",
          /** 'asc' = oldest first (like Quicken); 'desc' = newest first (the default). */
          order: "desc",
          limit: 500,
        };
      } else {
        this.registerQuery = JSON.parse(rq);
      }

      localStorage.setItem(
        "register_query",
        JSON.stringify(this.registerQuery),
      );
    });

    firstValueFrom(this.api.getCategories())
      .then((c) => this.categories.set(c))
      .catch((e) => this.ui.error(errorMessage(e)));
  }

  typeLabel(type: string): string {
    return ACCOUNT_TYPES.find((t) => t.value === type)?.label ?? type;
  }

  // ---- Loading -------------------------------------------------------------

  /** Reload the account (for its balance) and the transaction list. */
  async reload(): Promise<void> {
    try {
      const [account, entries] = await Promise.all([
        firstValueFrom(this.api.getAccount(this.accountId())),
        firstValueFrom(
          this.api.getTransactions({
            accountId: this.accountId(),
            ...this.registerQuery,
          }),
        ),
      ]);
      this.account.set(account);
      this.entries.set(entries);
      this.onStatusFilterChange();
    } catch (e) {
      this.ui.error(errorMessage(e));
    }
  }

  setAllTime(value: boolean): void {
    this.allTime.set(value);
    void this.reload();
  }

  setMonth(value: string): void {
    if (!value) return;
    this.month.set(value);
    void this.reload();
  }

  // ---- Display helpers -----------------------------------------------------

  description(e: RegisterEntry): string {
    if (e.kind === "transfer") {
      const direction = e.totalCents < 0 ? "to" : "from";
      return `Transfer ${direction} ${e.transferAccountName ?? "another account"}`;
    }
    return e.payee || (e.kind === "deposit" ? "Deposit" : "—");
  }

  checkNumber(e: RegisterEntry): string {
    if (e.kind === "normal") {
      return e.checkNumber ?? "";
    }
    return "";
  }

  payment(e: RegisterEntry): string {
    return e.totalCents < 0 ? this.fmt(Math.abs(e.totalCents)) : "";
  }

  deposit(e: RegisterEntry): string {
    return e.totalCents > 0 ? this.fmt(Math.abs(e.totalCents)) : "";
  }

  balance(e: RegisterEntry): string {
    return this.fmt(e.balanceCents ?? 0);
  }

  locked(e: RegisterEntry): boolean {
    return e.cleared === "reconciled";
  }

  amountValue(e: RegisterEntry): string {
    return (Math.abs(e.totalCents) / 100).toFixed(2);
  }

  categoryId(e: RegisterEntry): string {
    return String(e.categories[0]?.categoryId ?? "");
  }

  // ---- Inline editing ------------------------------------------------------

  /** Purchase spread over 2+ categories: edit it in the split dialog. */
  isSplit(e: RegisterEntry): boolean {
    return e.kind === "normal" && e.categories.length > 1;
  }

  canSplit(e: RegisterEntry): boolean {
    return e.kind === "normal" && !this.locked(e);
  }

  canEditAmount(e: RegisterEntry, column: "payment" | "deposit"): boolean {
    if (this.locked(e) || this.isSplit(e)) return false;
    return column === "payment" ? e.totalCents <= 0 : e.totalCents >= 0;
  }

  /** Split transactions (2+ categories) can't be edited as a single select. */
  canEditCategory(e: RegisterEntry): boolean {
    return e.kind !== "transfer" && e.categories.length <= 1;
  }

  private buildPatch(
    e: RegisterEntry,
    field: EditField,
    raw: string,
  ): Record<string, unknown> | null {
    const text = raw.trim();
    switch (field) {
      case "txnDate":
        return text ? { txnDate: text } : null;
      case "checkNumber":
        return { checkNumber: text || null };
      case "payee":
        return { payee: text || null };
      case "memo":
        return { memo: text || null };

      case "category": {
        // Single-split purchase: replace its one split.
        const memo = e.categories[0]?.memo ?? null;
        return {
          splits: [
            { categoryId: Number(text), amountCents: e.totalCents, memo },
          ],
        };
      }

      case "payment":
      case "deposit": {
        const cents = parseCents(text);
        if (cents === null || cents === 0) {
          this.ui.error("Enter a valid amount.");
          return null;
        }
        const abs = Math.abs(cents);
        if (e.kind === "transfer") return { amountCents: abs }; // server flips the sign per half
        const totalCents = field === "payment" ? -abs : abs;
        if (e.kind === "deposit") return { totalCents }; // server re-allocates
        // Purchase with one split: keep total and split in step.
        const first = e.categories[0];
        return {
          totalCents,
          splits: [
            {
              categoryId: first.categoryId,
              amountCents: totalCents,
              memo: first.memo ?? null,
            },
          ],
        };
      }
    }
  }

  private async update(
    e: RegisterEntry,
    patch: Record<string, unknown>,
  ): Promise<void> {
    switch (e.kind) {
      case "normal":
        await firstValueFrom(this.api.updatePurchase(e.id, patch));
        break;
      case "deposit":
        await firstValueFrom(this.api.updateDeposit(e.id, patch));
        break;
      case "transfer":
        if (!e.transferId) throw new Error("This transfer has no transfer id");
        await firstValueFrom(this.api.updateTransfer(e.transferId, patch));
        break;
    }
  }

  async saveField(
    e: RegisterEntry,
    field: EditField,
    raw: string,
  ): Promise<void> {
    const patch = this.buildPatch(e, field, raw);
    if (!patch) return;
    await this.act(() => this.update(e, patch));
  }

  async openSplits(e: RegisterEntry): Promise<void> {
    if (!this.canSplit(e)) return;
    const sign = e.totalCents > 0 ? 1 : -1;

    const ref = this.dialog.open<SplitDialog, SplitDialogData, SplitResult[]>(
      SplitDialog,
      {
        width: "640px",
        data: {
          originalCents: Math.abs(e.totalCents),
          categories: this.activeCategories(),
          rows: e.categories.map((c) => ({
            categoryId: c.categoryId,
            cents: Math.abs(c.amountCents),
            memo: c.memo ?? null,
          })),
        },
      },
    );

    const result = await firstValueFrom(ref.afterClosed());
    if (!result) return;

    const splits = result.map((r) => ({
      categoryId: r.categoryId,
      amountCents: sign * r.cents,
      memo: r.memo,
    }));
    const totalCents = splits.reduce((s, r) => s + r.amountCents, 0);
    await this.act(() => this.update(e, { totalCents, splits }));
  }
  categoryText(e: RegisterEntry): string {
    if (e.kind === "transfer") return "";
    return e.categories.map((c) => c.name).join(", ");
  }

  clearedIcon(e: RegisterEntry): string {
    switch (e.cleared) {
      case "reconciled":
        return "lock";
      case "cleared":
        return "check_circle";
      default:
        return "radio_button_unchecked";
    }
  }

  // ---- New transaction row -------------------------------------------------

  /** Category names of the draft's splits, for the category cell. */
  draftSplitText(): string {
    const names = new Map(this.categories().map((c) => [c.id, c.name]));
    return this.draft.splits
      .map((s) => names.get(s.categoryId) ?? "?")
      .join(", ");
  }

  onDraftTargetChange(): void {
    if (this.draft.target !== "split") this.draft.splits = [];
  }

  /** Only one of payment/deposit can hold an amount. */
  onDraftAmount(column: "payment" | "deposit"): void {
    if (column === "payment" && this.draft.payment.trim())
      this.draft.deposit = "";
    if (column === "deposit" && this.draft.deposit.trim())
      this.draft.payment = "";
  }

  async openDraftSplits(): Promise<void> {
    const d = this.draft;
    const total = Math.abs(parseDollars(d.payment || d.deposit) ?? 0);
    const rows =
      d.splits.length > 0
        ? d.splits.map((s) => ({ ...s }))
        : d.target.startsWith("c:")
          ? [
              {
                categoryId: Number(d.target.slice(2)),
                cents: total,
                memo: null,
              },
            ]
          : [];

    const ref = this.dialog.open<SplitDialog, SplitDialogData, SplitResult[]>(
      SplitDialog,
      {
        width: "640px",
        data: {
          originalCents: total,
          categories: this.activeCategories(),
          rows,
        },
      },
    );
    const result = await firstValueFrom(ref.afterClosed());
    if (!result) return;

    d.splits = result;
    d.target = "split";
    // No amount typed yet: take it from the splits, as a payment.
    if (!d.payment.trim() && !d.deposit.trim()) {
      d.payment = (result.reduce((s, r) => s + r.cents, 0) / 100).toFixed(2);
    }
  }

  async saveNew(): Promise<void> {
    if (this.saving()) return;
    this.saving.set(true);
    try {
      const message = await this.createFromDraft();
      this.draft = emptyDraft(this.draft.date); // keep the date for the next entry
      this.ui.ok(message);
      await this.reload();
      void this.accountsStore.load();
    } catch (e) {
      this.ui.error(errorMessage(e));
    } finally {
      this.saving.set(false);
    }
  }

  /** Validate the draft, create the transaction, and return a success message. */
  private async createFromDraft(): Promise<string> {
    const d = this.draft;
    const isDeposit = d.deposit.trim() !== "";
    const cents = parseDollars(isDeposit ? d.deposit : d.payment);
    if (cents === null || cents <= 0) {
      throw new Error("Enter a payment or deposit amount greater than zero");
    }
    if (!d.date) throw new Error("Enter a date");
    if (!d.target)
      throw new Error("Choose a category, transfer account, or deposit");

    const accountId = this.accountId();
    const cleared = d.cleared ? ("cleared" as const) : undefined;
    const payee = d.payee.trim() || null;
    const memo = d.memo.trim() || null;
    const checkNumber = d.checkNumber.trim() || null;

    if (d.target === "deposit") {
      if (!isDeposit)
        throw new Error("A plan-allocated deposit goes in the Deposit column");
      const dep = await firstValueFrom(
        this.api.createDeposit({
          accountId,
          txnDate: d.date,
          amountCents: cents,
          payee,
          memo,
          checkNumber,
          cleared,
        }),
      );
      const parts = dep.splits.map(
        (s) => `${s.categoryName} ${formatCents(s.amountCents)}`,
      );
      return `Deposit added${parts.length ? ": " + parts.join(", ") : "."}`;
    }

    if (d.target.startsWith("t:")) {
      const other = Number(d.target.slice(2));
      await firstValueFrom(
        this.api.createTransfer({
          fromAccountId: isDeposit ? other : accountId,
          toAccountId: isDeposit ? accountId : other,
          txnDate: d.date,
          amountCents: cents,
          payee,
          memo,
          cleared,
        }),
      );
      return "Transfer added.";
    }

    // Purchase (payment) or refund (deposit) against one or more categories.
    const sign = isDeposit ? 1 : -1;
    const base = {
      accountId,
      txnDate: d.date,
      amountCents: sign * cents,
      payee,
      memo,
      checkNumber,
      cleared,
    };
    if (d.target === "split") {
      const sum = d.splits.reduce((s, r) => s + r.cents, 0);
      if (sum !== cents) {
        throw new Error(
          `Splits add up to ${formatCents(sum)} but the amount is ${formatCents(cents)}`,
        );
      }
      const splits = d.splits.map((r) => ({
        categoryId: r.categoryId,
        amountCents: sign * r.cents,
        memo: r.memo,
      }));
      await firstValueFrom(this.api.createPurchase({ ...base, splits }));
    } else {
      await firstValueFrom(
        this.api.createPurchase({
          ...base,
          categoryId: Number(d.target.slice(2)),
        }),
      );
    }
    return isDeposit ? "Refund added." : "Purchase added.";
  }

  // --------- Filter handler -------------------------------------------------
  onFilterChange() {
    this.reload();
  }

  onStatusFilterChange() {
    if (this.filterStatus() == "all") {
      this.filteredEntries.set(this.entries());
    } else {
      this.filteredEntries.set(
        this.entries().filter((entry) => entry.cleared == this.filterStatus()),
      );
    }
  }

  // ---- Row actions ---------------------------------------------------------

  /** Run an action, then reload the list and balance. */
  private async act(fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
      await this.reload();
      void this.accountsStore.load();
    } catch (e) {
      this.ui.error(errorMessage(e));
    }
  }

  toggleCleared(e: RegisterEntry): Promise<void> {
    const next: ClearedStatus =
      e.cleared === "cleared" ? "uncleared" : "cleared";
    return this.act(async () => {
      switch (e.kind) {
        case "normal":
          await firstValueFrom(
            this.api.updatePurchase(e.id, { cleared: next }),
          );
          break;
        case "deposit":
          await firstValueFrom(this.api.updateDeposit(e.id, { cleared: next }));
          break;
        case "transfer":
          if (!e.transferId)
            throw new Error("This transfer has no transfer id");
          // The negative half is the "from" side, the positive half the "to" side.
          await firstValueFrom(
            this.api.updateTransfer(
              e.transferId,
              e.totalCents < 0 ? { fromCleared: next } : { toCleared: next },
            ),
          );
          break;
        default:
          break;
      }
    });
  }

  async remove(e: RegisterEntry): Promise<void> {
    const ok = await this.ui.confirm({
      title:
        e.kind === "transfer"
          ? "Delete this transfer?"
          : "Delete this transaction?",
      message:
        e.kind === "transfer"
          ? "Both sides of the transfer will be deleted."
          : `${this.description(e)} on ${e.txnDate} for ${formatCents(e.totalCents)}.`,
      confirmLabel: "Delete",
    });
    if (!ok) return;

    await this.act(async () => {
      switch (e.kind) {
        case "normal":
          await firstValueFrom(this.api.deletePurchase(e.id));
          break;
        case "deposit":
          await firstValueFrom(this.api.deleteDeposit(e.id));
          break;
        case "transfer":
          if (!e.transferId)
            throw new Error("This transfer has no transfer id");
          await firstValueFrom(this.api.deleteTransfer(e.transferId));
          break;
        default:
          break;
      }
    });
  }
}
