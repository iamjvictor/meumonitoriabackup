'use client';

import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const badgeVariants = cva(
  'inline-flex min-h-6 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-bold leading-4 whitespace-nowrap',
  {
    variants: {
      variant: {
        success: 'bg-[#E8F3EC] text-[#2E5B37]',
        warning: 'bg-[#FEF3C7] text-[#B54708]',
        danger: 'bg-[#FEE4E2] text-[#B42318]',
        brand: 'bg-[#0F2942]/10 text-[#0F2942]',
        highlight: 'border border-[#76D69B]/25 bg-[#76D69B]/15 text-[#76D69B]',
        espresso: 'border border-[#6A5243] bg-[#32261E] text-[#E8D9C5]',
        neutral: 'bg-slate-100 text-slate-700',
      },
    },
    defaultVariants: {
      variant: 'neutral',
    },
  },
);

const dotColorByVariant: Record<NonNullable<VariantProps<typeof badgeVariants>['variant']>, string> = {
  success: 'bg-[#2E5B37]',
  warning: 'bg-[#B54708]',
  danger: 'bg-[#B42318]',
  brand: 'bg-[#0F2942]',
  highlight: 'bg-[#76D69B]',
  espresso: 'bg-[#D2C2AE]',
  neutral: 'bg-slate-500',
};

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {
  dot?: boolean;
}

export function Badge({
  variant = 'neutral',
  dot = false,
  className,
  children,
  ...props
}: BadgeProps) {
  const safeVariant = variant ?? 'neutral';
  return (
    <span className={cn(badgeVariants({ variant: safeVariant }), className)} {...props}>
      {dot && <span aria-hidden="true" className={cn('h-1.5 w-1.5 shrink-0 rounded-full', dotColorByVariant[safeVariant])} />}
      {children}
    </span>
  );
}
