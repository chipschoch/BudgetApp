import { Component, OnInit, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatCardModule } from '@angular/material/card';
import { MatCheckboxModule } from '@angular/material/checkbox';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatIconModule } from '@angular/material/icon';
import { MatInputModule } from '@angular/material/input';
import { MatTableModule } from '@angular/material/table';
import { firstValueFrom } from 'rxjs';
import { ApiService } from '../../core/api.service';
import { errorMessage } from '../../core/api-error.interceptor';
import { Category } from '../../core/api.models';
import { UiService } from '../../core/ui.service';
import { monthLabel } from '../../core/dates';
import { formatCents } from '../../core/money';

@Component({
  selector: 'app-categories-page',
  imports: [
    FormsModule,
    MatButtonModule,
    MatCardModule,
    MatCheckboxModule,
    MatFormFieldModule,
    MatIconModule,
    MatInputModule,
    MatTableModule,
  ],
  template: `
    <div class="page-header">
      <h1>Categories</h1>
      <mat-checkbox name="inactive" [ngModel]="includeInactive()" (ngModelChange)="setIncludeInactive($event)">
        Show inactive
      </mat-checkbox>
    </div>

    <mat-card appearance="outlined">
      <mat-card-content>
        <form class="spaced" (ngSubmit)="create()">
          <mat-form-field subscriptSizing="dynamic">
            <mat-label>New category name</mat-label>
            <input matInput name="newName" [(ngModel)]="newName" maxlength="100" required />
          </mat-form-field>
          <button mat-flat-button type="submit" [disabled]="!newName.trim()">
            <mat-icon>add</mat-icon>
            Add category
          </button>
        </form>
        <p class="muted">
          A new category only receives deposits once you add it to a month's plan (Budget → Edit plan).
        </p>
      </mat-card-content>
    </mat-card>

    <mat-card appearance="outlined">
      <table mat-table [dataSource]="categories()">
        <ng-container matColumnDef="name">
          <th mat-header-cell *matHeaderCellDef>Name</th>
          <td mat-cell *matCellDef="let c">
            @if (editingId === c.id) {
              <form class="spaced" (ngSubmit)="saveRename(c)">
                <mat-form-field subscriptSizing="dynamic">
                  <mat-label>Name</mat-label>
                  <input matInput name="editName" [(ngModel)]="editName" maxlength="100" required />
                </mat-form-field>
                <button mat-flat-button type="submit">Save</button>
                <button mat-button type="button" (click)="editingId = null">Cancel</button>
              </form>
            } @else {
              {{ c.name }}
              @if (!c.isActive) { <span class="tag">inactive</span> }
            }
          </td>
        </ng-container>

        <ng-container matColumnDef="balance">
          <th mat-header-cell *matHeaderCellDef class="num">Balance</th>
          <td mat-cell *matCellDef="let c" class="num" [class.neg]="c.balanceCents < 0">{{ fmt(c.balanceCents) }}</td>
        </ng-container>

        <ng-container matColumnDef="actions">
          <th mat-header-cell *matHeaderCellDef></th>
          <td mat-cell *matCellDef="let c" class="actions">
            @if (editingId !== c.id) {
              <button mat-button type="button" (click)="startRename(c)">Rename</button>
              @if (c.isActive) {
                <button mat-button type="button" class="danger" (click)="deactivate(c)">Deactivate</button>
              } @else {
                <button mat-button type="button" (click)="activate(c)">Activate</button>
              }
            }
          </td>
        </ng-container>

        <tr mat-header-row *matHeaderRowDef="columns"></tr>
        <tr mat-row *matRowDef="let row; columns: columns" [class.dim]="!row.isActive"></tr>
        <tr class="mat-row" *matNoDataRow>
          <td class="mat-cell muted" [attr.colspan]="columns.length">No categories yet.</td>
        </tr>
      </table>
    </mat-card>
  `,
})
export class CategoriesPage implements OnInit {
  private readonly api = inject(ApiService);
  private readonly ui = inject(UiService);

  readonly fmt = formatCents;
  readonly columns = ['name', 'balance', 'actions'];
  readonly categories = signal<Category[]>([]);
  readonly includeInactive = signal(false);

  newName = '';
  editingId: number | null = null;
  editName = '';

  ngOnInit(): void {
    void this.load();
  }

  setIncludeInactive(value: boolean): void {
    this.includeInactive.set(value);
    void this.load();
  }

  async load(): Promise<void> {
    try {
      this.categories.set(await firstValueFrom(this.api.getCategories(this.includeInactive())));
    } catch (e) {
      this.ui.error(errorMessage(e));
    }
  }

  /** Run an action, report the result, and reload the list. */
  private async act(fn: () => Promise<string | void>): Promise<void> {
    try {
      const message = await fn();
      if (message) this.ui.ok(message);
      await this.load();
    } catch (e) {
      this.ui.error(errorMessage(e));
    }
  }

  create(): Promise<void> {
    return this.act(async () => {
      const created = await firstValueFrom(this.api.createCategory(this.newName));
      this.newName = '';
      return `Added "${created.name}".`;
    });
  }

  startRename(c: Category): void {
    this.editingId = c.id;
    this.editName = c.name;
  }

  saveRename(c: Category): Promise<void> {
    return this.act(async () => {
      await firstValueFrom(this.api.renameCategory(c.id, this.editName));
      this.editingId = null;
    });
  }

  activate(c: Category): Promise<void> {
    return this.act(async () => {
      await firstValueFrom(this.api.activateCategory(c.id));
      return `"${c.name}" is active again. Add it to a month's plan to fund it.`;
    });
  }

  async deactivate(c: Category): Promise<void> {
    const ok = await this.ui.confirm({
      title: `Deactivate "${c.name}"?`,
      message:
        'It will be removed from the current month\'s plan and every later plan. Past months and ' +
        'existing transactions are not changed. Its balance must be zero.',
      confirmLabel: 'Deactivate',
    });
    if (!ok) return;

    await this.act(async () => {
      const result = await firstValueFrom(this.api.deactivateCategory(c.id));
      const months = result.removedFromMonths.map(monthLabel);
      return months.length > 0
        ? `"${c.name}" deactivated and removed from: ${months.join(', ')}.`
        : `"${c.name}" deactivated.`;
    });
  }
}
