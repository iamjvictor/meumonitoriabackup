'use client';

import * as React from 'react';
import { X } from 'lucide-react';
import { cn } from '@/lib/utils';

export type ModalSize = 'sm' | 'md' | 'lg' | 'xl';

const modalSizeClasses: Record<ModalSize, string> = {
  sm: 'max-w-md',
  md: 'max-w-[34rem]',
  lg: 'max-w-[40rem]',
  xl: 'max-w-4xl',
};

export interface ModalProps {
  open: boolean;
  onClose: () => void;
  labelledBy: string;
  size?: ModalSize;
  closeDisabled?: boolean;
  children: React.ReactNode;
  className?: string;
}

export function Modal({
  open,
  onClose,
  labelledBy,
  size = 'md',
  closeDisabled = false,
  children,
  className,
}: ModalProps) {
  React.useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !closeDisabled) onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, closeDisabled, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#09120D]/75 p-3 backdrop-blur-[5px] sm:p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !closeDisabled) onClose();
      }}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy}
        className={cn(
          'flex max-h-[calc(100dvh-1.5rem)] w-full flex-col overflow-hidden rounded-[24px] border border-[#6A5243] bg-[#241B15] text-[#F5F1E8] shadow-[0_28px_64px_-16px_rgba(0,0,0,0.65)] sm:max-h-[calc(100dvh-2rem)]',
          modalSizeClasses[size],
          className,
        )}
      >
        {children}
      </section>
    </div>
  );
}

export interface ModalHeaderProps {
  titleId: string;
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  eyebrow?: React.ReactNode;
  onClose?: () => void;
  closeDisabled?: boolean;
}

export function ModalHeader({
  titleId,
  title,
  subtitle,
  eyebrow,
  onClose,
  closeDisabled = false,
}: ModalHeaderProps) {
  return (
    <header className="flex items-start justify-between gap-4 border-b border-[#4D3B2F] bg-[#1C1510] px-5 py-4 sm:px-6 sm:py-5">
      <div className="min-w-0">
        {eyebrow && <div className="mb-1.5">{eyebrow}</div>}
        <h2 id={titleId} className="font-heading text-lg font-bold leading-snug text-[#F5F1E8]">
          {title}
        </h2>
        {subtitle && (
          <p className="mt-1 break-words text-xs text-[#D2C2AE] sm:text-sm">{subtitle}</p>
        )}
      </div>
      {onClose && (
        <button
          type="button"
          aria-label="Fechar"
          disabled={closeDisabled}
          onClick={onClose}
          className="grid h-9 w-9 shrink-0 place-items-center rounded-[10px] border border-[#6A5243] bg-[#32261E] text-[#F5F1E8] transition-colors hover:bg-[#3D2E24] disabled:opacity-50"
        >
          <X className="h-4 w-4" />
        </button>
      )}
    </header>
  );
}

export interface ModalTabItem<T extends string> {
  id: T;
  label: string;
}

export interface ModalTabsProps<T extends string> {
  tabs: ModalTabItem<T>[];
  activeTab: T;
  onChange: (tabId: T) => void;
  ariaLabel?: string;
}

export function ModalTabs<T extends string>({
  tabs,
  activeTab,
  onChange,
  ariaLabel = 'Abas do modal',
}: ModalTabsProps<T>) {
  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className="flex flex-wrap gap-1.5 border-b border-[#4D3B2F] bg-[#1C1510] px-5 pb-3 sm:px-6"
    >
      {tabs.map((tab) => {
        const isActive = tab.id === activeTab;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={isActive}
            onClick={() => onChange(tab.id)}
            className={cn(
              'min-h-9 rounded-[10px] border px-3.5 text-xs font-bold transition-colors',
              isActive
                ? 'border-[#6A5243] bg-[#47362A] text-white'
                : 'border-transparent bg-transparent text-[#D2C2AE] hover:bg-[#32261E] hover:text-[#F5F1E8]',
            )}
          >
            {tab.label}
          </button>
        );
      })}
    </div>
  );
}

export function ModalBody({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn('min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-5 sm:px-6', className)}
      {...props}
    />
  );
}

export function ModalFooter({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <footer
      className={cn(
        'flex flex-col-reverse gap-2.5 border-t border-[#4D3B2F] bg-[#1C1510] px-5 py-4 sm:flex-row sm:justify-end sm:px-6',
        className,
      )}
      {...props}
    />
  );
}
