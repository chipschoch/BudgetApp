import { Routes } from '@angular/router';

export const routes: Routes = [
  { path: '', pathMatch: 'full', redirectTo: 'accounts' },
  {
    path: 'budget',
    loadComponent: () => import('./pages/budget/budget-page').then((m) => m.BudgetPage),
  },
  {
    path: 'budget/:month/plan',
    loadComponent: () => import('./pages/plan/plan-editor-page').then((m) => m.PlanEditorPage),
  },
  {
    // Accounts panel on the left; the selected account's register on the right.
    path: 'accounts',
    loadComponent: () => import('./pages/accounts/accounts-page').then((m) => m.AccountsPage),
    children: [
      {
        path: '',
        pathMatch: 'full',
        loadComponent: () => import('./pages/accounts/accounts-page').then((m) => m.AccountsHome),
      },
      {
        path: ':id',
        loadComponent: () => import('./pages/register/register-page').then((m) => m.RegisterPage),
      },
    ],
  },
  {
    path: 'categories',
    loadComponent: () => import('./pages/categories/categories-page').then((m) => m.CategoriesPage),
  },
  { path: '**', redirectTo: 'budget' },
];
