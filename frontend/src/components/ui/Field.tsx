'use client';

import * as React from 'react';
import { cn } from '@/lib/utils';

type FieldTone = 'light' | 'espresso';
type FieldSize = 'sm' | 'md';

const baseFieldClass = (tone: FieldTone, size: FieldSize) =>
  cn(
    'w-full border font-medium outline-none transition-colors disabled:cursor-not-allowed disabled:opacity-55',
    size === 'sm' ? 'min-h-9 rounded-[10px] px-2.5 text-xs' : 'min-h-11 rounded-xl px-3.5 text-sm',
    tone === 'light'
      ? 'border-[#0F2942]/22 bg-white text-[#0F2942] placeholder:text-[#0F2942]/45 focus:border-[#2E5B37] focus:ring-2 focus:ring-[#2E5B37]/15'
      : 'border-[#6A5243] bg-[#1C1510] text-[#F5F1E8] placeholder:text-[#D2C2AE]/65 focus:border-[#76D69B] focus:ring-2 focus:ring-[#76D69B]/20',
  );

export interface FieldInputProps extends React.InputHTMLAttributes<HTMLInputElement> {
  tone?: FieldTone;
  fieldSize?: FieldSize;
}

export function FieldInput({
  tone = 'light',
  fieldSize = 'md',
  className,
  ...props
}: FieldInputProps) {
  return <input className={cn(baseFieldClass(tone, fieldSize), className)} {...props} />;
}

export interface FieldSelectProps extends React.SelectHTMLAttributes<HTMLSelectElement> {
  tone?: FieldTone;
  fieldSize?: FieldSize;
}

export function FieldSelect({
  tone = 'light',
  fieldSize = 'md',
  className,
  ...props
}: FieldSelectProps) {
  return <select className={cn(baseFieldClass(tone, fieldSize), className)} {...props} />;
}

export interface FieldTextareaProps extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {
  tone?: FieldTone;
}

export function FieldTextarea({
  tone = 'light',
  className,
  ...props
}: FieldTextareaProps) {
  return (
    <textarea
      className={cn(
        'w-full rounded-xl border p-3 text-sm font-medium outline-none transition-colors disabled:cursor-not-allowed disabled:opacity-55',
        tone === 'light'
          ? 'border-[#0F2942]/22 bg-white text-[#0F2942] placeholder:text-[#0F2942]/45 focus:border-[#2E5B37] focus:ring-2 focus:ring-[#2E5B37]/15'
          : 'border-[#6A5243] bg-[#1C1510] text-[#F5F1E8] placeholder:text-[#D2C2AE]/65 focus:border-[#76D69B] focus:ring-2 focus:ring-[#76D69B]/20',
        className,
      )}
      {...props}
    />
  );
}
