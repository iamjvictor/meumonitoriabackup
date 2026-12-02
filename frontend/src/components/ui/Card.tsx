'use client';

import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const cardVariants = cva('min-w-0', {
  variants: {
    variant: {
      surface:
        'rounded-[20px] border border-[#F5F1E8]/20 bg-white text-[#0F2942] shadow-[0_14px_34px_-22px_rgba(3,12,8,0.65)]',
      glass:
        'glass-surface-warm rounded-[20px] text-[#2C1E16]',
      kpi:
        'glass-surface-warm flex flex-col justify-start gap-2 rounded-[20px] text-[#2C1E16]',
      subtle:
        'rounded-2xl border border-[#3E2B20]/12 bg-[#F8F5EE]/90 text-[#2C1E16]',
      dark:
        'rounded-[20px] border border-[#76D69B]/25 bg-[#0B1D14]/92 text-[#F2F7F4] backdrop-blur-md shadow-[0_18px_40px_-22px_rgba(0,0,0,0.75)]',
    },
    padding: {
      none: 'p-0',
      sm: 'p-4',
      md: 'p-4 sm:p-5',
      lg: 'p-5 sm:p-6',
    },
  },
  defaultVariants: {
    variant: 'surface',
    padding: 'lg',
  },
});

export interface CardProps
  extends React.HTMLAttributes<HTMLDivElement>,
    VariantProps<typeof cardVariants> {
  as?: 'div' | 'section' | 'aside' | 'article';
}

export function Card({
  as: Component = 'div',
  variant,
  padding,
  className,
  ...props
}: CardProps) {
  return (
    <Component
      className={cn(cardVariants({ variant, padding }), className)}
      {...props}
    />
  );
}
