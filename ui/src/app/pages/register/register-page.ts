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
import { ActivatedRoute, RouterLink } from "@angular/router";
import { firstValueFrom } from "rxjs";
import { ApiService } from "../../core/api.service";
import { errorMessage } from "../../core/api-error.interceptor";
import {
  ACCOUNT_TYPES,
  Account,
  ClearedStatus,
  RegisterEntry,
} from "../../core/api.models";
import { currentMonth, monthLabel } from "../../core/dates";
import { formatCents, parseCents } from "../../core/money";
import { UiService } from "../../core/ui.service";
import { AddTransaction } from "../../shared/add-transaction";
import { InlineEdit } from "../../shared/inline-edit";
import { SplitDialog, SplitDialogData, SplitResult } from "./split-dialog";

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
    RouterLink,
    MatButtonModule,
    MatCardModule,
    MatCheckboxModule,
    MatFormFieldModule,
    MatIconModule,
    MatInputModule,
    MatTableModule,
    AddTransaction,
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

  // ---- Inline editing ------------------------------------------------------

  readonly categories = signal<{ id: number; name: string }[]>([]);
  readonly categoryOptions = computed(() =>
    this.categories().map((c) => ({ value: String(c.id), label: c.name })),
  );
  private readonly activeCategories = computed(() =>
    this.categories().filter((c) => c.isActive),
  );
  readonly fmt = formatCents;
  readonly label = monthLabel;
  readonly columns = [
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

  accountId = 0;

  readonly account = signal<Account | null>(null);
  readonly entries = signal<RegisterEntry[]>([]);
  readonly month = signal(currentMonth());
  readonly allTime = signal(false);

  constructor() {
    this.route.paramMap.pipe(takeUntilDestroyed()).subscribe((params) => {
      this.accountId = Number(params.get("id"));
      void this.reload();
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
        firstValueFrom(this.api.getAccount(this.accountId)),
        firstValueFrom(
          this.api.getTransactions({
            accountId: this.accountId,
            ...(this.allTime() ? {} : { month: this.month() }),
            limit: 500,
          }),
        ),
      ]);
      this.account.set(account);
      this.entries.set(entries);
    } catch (e) {
      this.ui.error(errorMessage(e));
    }
  }

  /** A transaction was added by the form above. */
  onSaved(): void {
    void this.reload();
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

  // ---- Row actions ---------------------------------------------------------

  /** Run an action, then reload the list and balance. */
  private async act(fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
      await this.reload();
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
