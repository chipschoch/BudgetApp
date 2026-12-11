import { Component, inject, signal } from "@angular/core";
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
import { formatCents } from "../../core/money";
import { UiService } from "../../core/ui.service";
import { AddTransaction } from "../../shared/add-transaction";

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
  ],
  templateUrl: "./register-page.html",
  styleUrls: ["./register-page.scss"],
})
export class RegisterPage {
  private readonly api = inject(ApiService);
  private readonly route = inject(ActivatedRoute);
  private readonly ui = inject(UiService);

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
