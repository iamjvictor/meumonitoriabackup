'use client';

import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const buttonVariants = cva(
  'inline-flex items-center justify-center gap-2 font-bold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 disabled:cursor-not-allowed disabled:opacity-50',
  {
    variants: {
      variant: {
        primary: 'bg-[#132E20] text-white hover:bg-[#1B4332] focus-visible:outline-[#2E5B37]',
        accent: 'bg-[#2E5B37] text-white hover:bg-[#1B4332] focus-visible:outline-[#76D69B]',
        navy: 'bg-[#0F2942] text-white hover:bg-[#173C67] focus-visible:outline-[#2E5B37]',
        secondary:
          'border border-[#0F2942]/20 bg-white text-[#0F2942] hover:bg-[#F8F5EE] focus-visible:outline-[#2E5B37]',
        onDark:
          'border border-[#76D69B]/30 bg-white/10 text-[#F5F1E8] hover:bg-white/15 focus-visible:outline-[#76D69B]',
        ghost:
          'bg-transparent text-[#0F2942]/80 hover:bg-[#0F2942]/5 hover:text-[#0F2942] focus-visible:outline-[#2E5B37]',
        danger: 'bg-[#B42318] text-white hover:bg-[#912018] focus-visible:outline-[#B42318]',
        dangerSoft:
          'bg-transparent text-[#B42318] hover:bg-[#FEE4E2] focus-visible:outline-[#B42318]',
        modalPrimary:
          'border border-[#76D69B]/35 bg-[#2E5B37] text-white hover:bg-[#366B41] focus-visible:outline-[#76D69B]',
        modalSecondary:
          'border border-[#6A5243] bg-[#32261E] text-[#F5F1E8] hover:bg-[#3D2E24] focus-visible:outline-[#76D69B]',
      },
      size: {
        sm: 'min-h-9 rounded-[10px] px-3 text-xs',
        md: 'min-h-11 rounded-xl px-4 text-sm',
        lg: 'min-h-12 rounded-xl px-5 text-sm',
      },
    },
    defaultVariants: {
      variant: 'primary',
      size: 'md',
    },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {}

export function Button({
  variant,
  size,
  className,
  type = 'button',
  ...props
}: ButtonProps) {
  return (
    <button
      type={type}
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
    />
  );
}
