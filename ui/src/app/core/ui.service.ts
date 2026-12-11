import { Injectable, inject } from '@angular/core';
import { MatDialog } from '@angular/material/dialog';
import { MatSnackBar } from '@angular/material/snack-bar';
import { firstValueFrom } from 'rxjs';
import { ConfirmData, ConfirmDialog } from '../shared/confirm-dialog';

/** Snackbar messages and confirmation dialogs, so pages don't deal with Material directly. */
@Injectable({ providedIn: 'root' })
export class UiService {
  private readonly snackBar = inject(MatSnackBar);
  private readonly dialog = inject(MatDialog);

  ok(message: string): void {
    this.snackBar.open(message, 'OK', { duration: 4000 });
  }

  error(message: string): void {
    this.snackBar.open(message, 'Dismiss', { duration: 10000, panelClass: 'snack-error' });
  }

  /** Resolves true if the user confirms. */
  async confirm(data: ConfirmData): Promise<boolean> {
    const ref = this.dialog.open<ConfirmDialog, ConfirmData, boolean>(ConfirmDialog, {
      data,
      width: '420px',
    });
    return (await firstValueFrom(ref.afterClosed())) === true;
  }
}
