import { ApiKeyRecord } from '../types/ApiKeyRecord';
import { BillingAccount } from '../types/BillingAccount';
import { UsageSummary } from '../types/UsageSummary';

export const usageSummary: UsageSummary = {
  periodLabel: 'Last 30 days',
  requests: 18432,
  tokensIn: 128400000,
  tokensOut: 48600000,
  latencyP50Ms: 820,
  spendUsd: 183.42,
  walletBalanceUsd: 96.8,
  trend: [
    { day: 'Jul 29', requests: 280, spendUsd: 3.4 },
    { day: 'Jul 31', requests: 420, spendUsd: 4.3 },
    { day: 'Aug 02', requests: 520, spendUsd: 5.9 },
    { day: 'Aug 04', requests: 610, spendUsd: 6.1 },
    { day: 'Aug 06', requests: 530, spendUsd: 5.4 },
    { day: 'Aug 08', requests: 690, spendUsd: 7.8 },
    { day: 'Aug 10', requests: 720, spendUsd: 8.1 },
    { day: 'Aug 12', requests: 650, spendUsd: 7.2 },
    { day: 'Aug 14', requests: 810, spendUsd: 8.8 },
    { day: 'Aug 16', requests: 930, spendUsd: 9.7 },
    { day: 'Aug 18', requests: 870, spendUsd: 9.1 },
    { day: 'Aug 20', requests: 760, spendUsd: 8.2 },
    { day: 'Aug 22', requests: 790, spendUsd: 8.5 },
    { day: 'Aug 24', requests: 880, spendUsd: 9.6 },
    { day: 'Aug 26', requests: 950, spendUsd: 10.2 },
  ],
  byModel: [
    { label: 'LingXi Code Fast', value: 8412, share: 45.6 },
    { label: 'LingXi Code Deep', value: 6128, share: 33.2 },
    { label: 'LingXi Chat', value: 3892, share: 21.2 },
  ],
  byKey: [
    { label: 'Desktop Beta', value: 8920, share: 48.4 },
    { label: 'CLI Stable', value: 6642, share: 36.0 },
    { label: 'Docs Sandbox', value: 2870, share: 15.6 },
  ],
  bySource: [
    { label: 'Desktop', value: 9098, share: 49.4 },
    { label: 'CLI', value: 6044, share: 32.8 },
    { label: 'Mobile Relay', value: 3290, share: 17.8 },
  ],
};

export const apiKeyRecords: ApiKeyRecord[] = [
  {
    id: 'key_desktop',
    name: 'Desktop Beta',
    prefix: 'lx_live',
    last4: '2h7q',
    maskedSecret: 'lx_live••••2h7q',
    scope: 'Full API',
    createdAt: '2026-08-04',
    lastUsedAt: '2 min ago',
    status: 'active',
  },
  {
    id: 'key_ci',
    name: 'CLI Preview',
    prefix: 'lx_live',
    last4: '9pk2',
    maskedSecret: 'lx_live••••9pk2',
    scope: 'Build agents',
    createdAt: '2026-08-11',
    lastUsedAt: '1 hour ago',
    status: 'active',
  },
  {
    id: 'key_docs',
    name: 'Docs Sandbox',
    prefix: 'lx_live',
    last4: '7av0',
    maskedSecret: 'lx_live••••7av0',
    scope: 'Docs examples',
    createdAt: '2026-08-15',
    lastUsedAt: 'Yesterday',
    status: 'disabled',
  },
];

export const billingAccount: BillingAccount = {
  subscriptionPlanId: 'pro',
  billingCycle: 'annual',
  nextRenewal: '2026-11-02',
  paymentMethod: 'Visa •••• 2048',
  walletBalanceUsd: 96.8,
  autoRechargeEnabled: true,
  autoRechargeThresholdUsd: 15,
  autoRechargeAmountUsd: 50,
  invoices: [
    { id: 'inv_aug', label: 'Pro annual renewal', amountUsd: 228, status: 'paid', issuedAt: '2026-08-02' },
    { id: 'inv_jul', label: 'API wallet top-up', amountUsd: 100, status: 'paid', issuedAt: '2026-07-20' },
    { id: 'inv_jun', label: 'API wallet top-up', amountUsd: 50, status: 'processing', issuedAt: '2026-06-14' },
  ],
  transactions: [
    { id: 'txn_1', label: 'Wallet top-up', amountUsd: 100, kind: 'top-up', at: '2026-08-20 10:12' },
    { id: 'txn_2', label: 'API usage', amountUsd: -38.64, kind: 'usage', at: '2026-08-24 22:48' },
    { id: 'txn_3', label: 'API usage', amountUsd: -26.88, kind: 'usage', at: '2026-08-26 18:20' },
  ],
};
