import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import {
  Account,
  AccountPatch,
  Category,
  DeactivationResult,
  DeleteResult,
  Deposit,
  DepositPatch,
  EnvelopeMove,
  EnvelopeMovePatch,
  MonthFundingRow,
  MonthPlan,
  NewAccount,
  NewDeposit,
  NewEnvelopeMove,
  NewPurchase,
  NewTransfer,
  PlannedMonth,
  Purchase,
  PurchasePatch,
  RegisterEntry,
  RegisterQuery,
  SavePlanInput,
  SavePlanResult,
  Transfer,
  TransferPatch,
} from './api.models';

/**
 * Every call to the backend lives in this class, grouped by resource.
 * Components inject ApiService and never touch HttpClient directly.
 *
 * Months are 'YYYY-MM' (or 'YYYY-MM-DD'; the server normalizes to the first
 * of the month). Errors arrive as ApiError (see api-error.interceptor.ts).
 */
@Injectable({ providedIn: 'root' })
export class ApiService {
  private readonly http = inject(HttpClient);
  private readonly base = '/api';

  /** Build query params, skipping undefined and null values. */
  private query(params: Record<string, string | number | boolean | null | undefined>): HttpParams {
    let p = new HttpParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null) p = p.set(key, String(value));
    }
    return p;
  }

  // ===========================================================================
  // Accounts
  // ===========================================================================

  getAccounts(includeClosed = false): Observable<Account[]> {
    return this.http.get<Account[]>(`${this.base}/accounts`, {
      params: this.query({ includeClosed }),
    });
  }

  getAccount(id: number): Observable<Account> {
    return this.http.get<Account>(`${this.base}/accounts/${id}`);
  }

  createAccount(body: NewAccount): Observable<Account> {
    return this.http.post<Account>(`${this.base}/accounts`, body);
  }

  updateAccount(id: number, patch: AccountPatch): Observable<Account> {
    return this.http.patch<Account>(`${this.base}/accounts/${id}`, patch);
  }

  /** 409 if the balance is not zero. */
  closeAccount(id: number): Observable<Account> {
    return this.http.post<Account>(`${this.base}/accounts/${id}/close`, {});
  }

  reopenAccount(id: number): Observable<Account> {
    return this.http.post<Account>(`${this.base}/accounts/${id}/reopen`, {});
  }

  // ===========================================================================
  // Categories
  // ===========================================================================

  getCategories(includeInactive = false): Observable<Category[]> {
    return this.http.get<Category[]>(`${this.base}/categories`, {
      params: this.query({ includeInactive }),
    });
  }

  getCategory(id: number): Observable<Category> {
    return this.http.get<Category>(`${this.base}/categories/${id}`);
  }

  createCategory(name: string): Observable<Category> {
    return this.http.post<Category>(`${this.base}/categories`, { name });
  }

  renameCategory(id: number, name: string): Observable<Category> {
    return this.http.patch<Category>(`${this.base}/categories/${id}`, { name });
  }

  activateCategory(id: number): Observable<Category> {
    return this.http.post<Category>(`${this.base}/categories/${id}/activate`, {});
  }

  /** 409 if the balance is not zero or it is the current/upcoming Misc category. */
  deactivateCategory(id: number): Observable<DeactivationResult> {
    return this.http.post<DeactivationResult>(`${this.base}/categories/${id}/deactivate`, {});
  }

  // ===========================================================================
  // Monthly plans
  // ===========================================================================

  getPlannedMonths(): Observable<PlannedMonth[]> {
    return this.http.get<PlannedMonth[]>(`${this.base}/plans`);
  }

  /** A month with no plan returns exists: false and no items. */
  getPlan(month: string): Observable<MonthPlan> {
    return this.http.get<MonthPlan>(`${this.base}/months/${month}/plan`);
  }

  /** Replaces the month's plan; optionally overwrites later months' plans. */
  savePlan(month: string, body: SavePlanInput): Observable<SavePlanResult> {
    return this.http.put<SavePlanResult>(`${this.base}/months/${month}/plan`, body);
  }

  /** Which later months applying this plan forward would overwrite. */
  previewApplyForward(month: string, through?: string): Observable<{ months: string[] }> {
    return this.http.get<{ months: string[] }>(`${this.base}/months/${month}/plan/forward-preview`, {
      params: this.query({ through }),
    });
  }

  /** Copy the most recent earlier plan into this month. */
  rollForwardPlan(month: string): Observable<MonthPlan> {
    return this.http.post<MonthPlan>(`${this.base}/months/${month}/plan/roll-forward`, {});
  }

  // ===========================================================================
  // Month funding
  // ===========================================================================

  getMonthFunding(month: string): Observable<MonthFundingRow[]> {
    return this.http.get<MonthFundingRow[]>(`${this.base}/months/${month}/funding`);
  }

  /** Redistribute the month's existing deposits under its current plan. */
  reallocateMonth(month: string): Observable<{ depositsReallocated: number }> {
    return this.http.post<{ depositsReallocated: number }>(`${this.base}/months/${month}/reallocate`, {});
  }

  // ===========================================================================
  // Deposits
  // ===========================================================================

  createDeposit(body: NewDeposit): Observable<Deposit> {
    return this.http.post<Deposit>(`${this.base}/deposits`, body);
  }

  getDeposit(id: number): Observable<Deposit> {
    return this.http.get<Deposit>(`${this.base}/deposits/${id}`);
  }

  updateDeposit(id: number, patch: DepositPatch): Observable<Deposit> {
    return this.http.patch<Deposit>(`${this.base}/deposits/${id}`, patch);
  }

  deleteDeposit(id: number): Observable<DeleteResult> {
    return this.http.delete<DeleteResult>(`${this.base}/deposits/${id}`);
  }

  // ===========================================================================
  // Purchases and refunds
  // ===========================================================================

  /** amountCents is negative for a purchase and positive for a refund. */
  createPurchase(body: NewPurchase): Observable<Purchase> {
    return this.http.post<Purchase>(`${this.base}/purchases`, body);
  }

  getPurchase(id: number): Observable<Purchase> {
    return this.http.get<Purchase>(`${this.base}/purchases/${id}`);
  }

  updatePurchase(id: number, patch: PurchasePatch): Observable<Purchase> {
    return this.http.patch<Purchase>(`${this.base}/purchases/${id}`, patch);
  }

  deletePurchase(id: number): Observable<DeleteResult> {
    return this.http.delete<DeleteResult>(`${this.base}/purchases/${id}`);
  }

  // ===========================================================================
  // Transfers (addressed by transferId, a UUID shared by both halves)
  // ===========================================================================

  createTransfer(body: NewTransfer): Observable<Transfer> {
    return this.http.post<Transfer>(`${this.base}/transfers`, body);
  }

  getTransfer(transferId: string): Observable<Transfer> {
    return this.http.get<Transfer>(`${this.base}/transfers/${transferId}`);
  }

  updateTransfer(transferId: string, patch: TransferPatch): Observable<Transfer> {
    return this.http.patch<Transfer>(`${this.base}/transfers/${transferId}`, patch);
  }

  deleteTransfer(transferId: string): Observable<DeleteResult> {
    return this.http.delete<DeleteResult>(`${this.base}/transfers/${transferId}`);
  }

  // ===========================================================================
  // Envelope moves
  // ===========================================================================

  createEnvelopeMove(body: NewEnvelopeMove): Observable<EnvelopeMove> {
    return this.http.post<EnvelopeMove>(`${this.base}/envelope-moves`, body);
  }

  getEnvelopeMove(id: number): Observable<EnvelopeMove> {
    return this.http.get<EnvelopeMove>(`${this.base}/envelope-moves/${id}`);
  }

  updateEnvelopeMove(id: number, patch: EnvelopeMovePatch): Observable<EnvelopeMove> {
    return this.http.patch<EnvelopeMove>(`${this.base}/envelope-moves/${id}`, patch);
  }

  deleteEnvelopeMove(id: number): Observable<DeleteResult> {
    return this.http.delete<DeleteResult>(`${this.base}/envelope-moves/${id}`);
  }

  // ===========================================================================
  // Register (read-only listing of transactions of every kind, newest first)
  // ===========================================================================

  getTransactions(filter: RegisterQuery = {}): Observable<RegisterEntry[]> {
    return this.http.get<RegisterEntry[]>(`${this.base}/transactions`, {
      params: this.query({ ...filter }),
    });
  }
}
