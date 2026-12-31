import { useEffect, useState } from 'react';
import {
  Check,
  Delete,
  Eye,
  EyeOff,
  RotateCcw,
  Space,
  X,
} from 'lucide-react';

export interface TouchKeyboardModalProps {
  open: boolean;
  title: string;
  initialValue: string;
  placeholder?: string;
  isPassword?: boolean;
  initialMode?: 'letters' | 'symbols' | 'numeric';
  confirmLabel?: string;
  hdLayout?: boolean;
  onConfirm: (value: string) => void;
  onClose: () => void;
}

const NUMBER_ROW = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'];
const QWERTY_ROW_1 = ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'];
const QWERTY_ROW_2 = ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l'];
const QWERTY_ROW_3 = ['z', 'x', 'c', 'v', 'b', 'n', 'm'];

const SYM_ROW_1 = ['!', '@', '#', '$', '%', '^', '&', '*', '(', ')'];
const SYM_ROW_2 = ['-', '_', '=', '+', '[', ']', '{', '}', '\\', '|'];
const SYM_ROW_3 = [';', ':', "'", '"', ',', '.', '<', '>', '/', '?'];

export function TouchKeyboardModal({
  open,
  title,
  initialValue,
  placeholder = 'Tap keys below…',
  isPassword = false,
  initialMode = 'letters',
  confirmLabel = 'Done',
  hdLayout = false,
  onConfirm,
  onClose,
}: TouchKeyboardModalProps) {
  const [value, setValue] = useState(initialValue);
  const [layout, setLayout] = useState<'letters' | 'symbols' | 'numeric'>(initialMode);
  const [shiftMode, setShiftMode] = useState<'off' | 'once' | 'caps'>('off');
  const [showText, setShowText] = useState(!isPassword);

  useEffect(() => {
    if (open) {
      setValue(initialValue);
      setLayout(initialMode);
      setShiftMode('off');
      setShowText(!isPassword);
    }
  }, [open, initialValue, initialMode, isPassword]);

  if (!open) return null;

  const isUpper = shiftMode !== 'off';

  const insertChar = (ch: string) => {
    setValue((prev) => prev + ch);
    if (shiftMode === 'once') {
      setShiftMode('off');
    }
  };

  const handleBackspace = () => {
    setValue((prev) => prev.slice(0, -1));
  };

  const handleShiftPress = () => {
    setShiftMode((prev) => {
      if (prev === 'off') return 'once';
      if (prev === 'once') return 'caps';
      return 'off';
    });
  };

  const renderedValue = showText ? value : '•'.repeat(value.length);

  const keyBaseClass = `${
    hdLayout ? 'min-h-[54px] text-lg' : 'min-h-[48px] text-base'
  } rounded-lg border border-[#243247] bg-[#161E2B] text-[#E6EDF5] font-medium flex items-center justify-center select-none active:bg-[#38BDF8] active:text-[#0B0F14] active:border-[#38BDF8] active:scale-[0.97] transition-all duration-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#38BDF8]`;

  const modKeyClass = `${
    hdLayout ? 'min-h-[54px] text-base' : 'min-h-[48px] text-sm'
  } rounded-lg border border-[#243247] bg-[#11161D] text-slate-200 font-semibold flex items-center justify-center gap-1.5 select-none active:bg-[#38BDF8] active:text-[#0B0F14] active:scale-[0.97] transition-all duration-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#38BDF8]`;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      className={`absolute inset-0 z-50 bg-[#0B0F14]/98 flex flex-col ${
        hdLayout ? 'p-3.5 gap-2.5' : 'p-2.5 gap-2'
      } overflow-hidden`}
    >
      {/* Compact Header */}
      <div className="flex items-center justify-between gap-2 shrink-0">
        <div className="min-w-0 flex items-center gap-2.5">
          <h3 className="text-sm font-semibold text-slate-100 truncate">{title}</h3>
          <span className="text-xs font-mono text-slate-400 tabular-nums shrink-0">
            {value.length} chars
          </span>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {isPassword && (
            <button
              type="button"
              onClick={() => setShowText((prev) => !prev)}
              className="min-h-[44px] px-3 rounded-lg border border-[#243247] bg-[#11161D] text-xs font-medium text-slate-200 flex items-center gap-1.5 active:bg-[#1E293B]"
            >
              {showText ? <EyeOff className="h-4 w-4 text-[#38BDF8]" /> : <Eye className="h-4 w-4 text-[#38BDF8]" />}
              <span>{showText ? 'Hide' : 'Show'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setValue('')}
            className="min-h-[44px] px-3 rounded-lg border border-[#243247] bg-[#11161D] text-xs font-medium text-slate-300 flex items-center gap-1.5 active:bg-[#1E293B]"
          >
            <RotateCcw className="h-4 w-4" />
            <span>Clear</span>
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Cancel keyboard input"
            className="min-h-[44px] min-w-[44px] px-3 rounded-lg border border-[#243247] bg-[#11161D] text-xs font-medium text-slate-300 flex items-center justify-center gap-1 active:bg-rose-950/50 active:text-rose-200"
          >
            <X className="h-4 w-4" />
            <span>Cancel</span>
          </button>
        </div>
      </div>

      {/* Live Input Preview + Primary Done CTA */}
      <div className="flex items-center gap-2 shrink-0">
        <div className="flex-1 min-w-0 min-h-[48px] px-3.5 py-2 rounded-lg bg-[#11161D] border border-[#38BDF8]/60 flex items-center overflow-x-auto">
          {value.length > 0 ? (
            <span className="font-mono text-lg text-slate-100 whitespace-pre tracking-wide">
              {renderedValue}
              <span className="inline-block w-0.5 h-5 bg-[#38BDF8] ml-0.5 align-middle animate-pulse" />
            </span>
          ) : (
            <span className="font-mono text-base text-slate-500">{placeholder}</span>
          )}
        </div>
        <button
          type="button"
          onClick={() => onConfirm(value)}
          className="min-h-[48px] px-5 rounded-lg bg-[#38BDF8] text-[#0B0F14] font-semibold text-base flex items-center gap-1.5 shrink-0 active:scale-[0.97] transition-transform"
        >
          <Check className="h-5 w-5" />
          <span>{confirmLabel}</span>
        </button>
      </div>

      {/* Keyboard Grid */}
      {layout === 'numeric' ? (
        <div className="flex-1 min-h-0 flex flex-col gap-2">
          <div className="flex-1 grid grid-cols-3 gap-2">
            {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((digit) => (
              <button
                key={digit}
                type="button"
                onClick={() => insertChar(digit)}
                className={`${keyBaseClass} text-2xl font-mono font-bold`}
              >
                {digit}
              </button>
            ))}
          </div>
          <div className="grid grid-cols-3 gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setLayout('letters')}
              className={`${modKeyClass} min-h-[54px] text-base`}
            >
              ABC
            </button>
            <button
              type="button"
              onClick={() => insertChar('0')}
              className={`${keyBaseClass} min-h-[54px] text-2xl font-mono font-bold`}
            >
              0
            </button>
            <button
              type="button"
              onClick={handleBackspace}
              aria-label="Backspace"
              className={`${modKeyClass} min-h-[54px] text-base text-amber-300`}
            >
              <Delete className="h-5 w-5" />
              <span>Del</span>
            </button>
          </div>
        </div>
      ) : layout === 'letters' ? (
        <div className="flex-1 min-h-0 flex flex-col gap-1.5">
          {/* Row 1: Numbers */}
          <div className="flex-1 grid grid-cols-10 gap-1.5">
            {NUMBER_ROW.map((num) => (
              <button
                key={num}
                type="button"
                onClick={() => insertChar(num)}
                className={`${keyBaseClass} font-mono`}
              >
                {num}
              </button>
            ))}
          </div>

          {/* Row 2: QWERTYUIOP */}
          <div className="flex-1 grid grid-cols-10 gap-1.5">
            {QWERTY_ROW_1.map((ch) => {
              const display = isUpper ? ch.toUpperCase() : ch;
              return (
                <button
                  key={ch}
                  type="button"
                  onClick={() => insertChar(display)}
                  className={keyBaseClass}
                >
                  {display}
                </button>
              );
            })}
          </div>

          {/* Row 3: ASDFGHJKL */}
          <div className="flex-1 grid grid-cols-9 gap-1.5 px-4">
            {QWERTY_ROW_2.map((ch) => {
              const display = isUpper ? ch.toUpperCase() : ch;
              return (
                <button
                  key={ch}
                  type="button"
                  onClick={() => insertChar(display)}
                  className={keyBaseClass}
                >
                  {display}
                </button>
              );
            })}
          </div>

          {/* Row 4: Shift + ZXCVBNM + Backspace */}
          <div className="flex-1 grid grid-cols-10 gap-1.5">
            <button
              type="button"
              onClick={handleShiftPress}
              className={`col-span-2 ${modKeyClass} ${
                shiftMode === 'caps'
                  ? 'border-[#38BDF8] bg-[#38BDF8]/25 text-[#38BDF8]'
                  : shiftMode === 'once'
                    ? 'border-[#38BDF8]/70 bg-[#38BDF8]/15 text-sky-200'
                    : ''
              }`}
            >
              {shiftMode === 'caps' ? 'CAPS' : 'Shift'}
            </button>
            {QWERTY_ROW_3.map((ch) => {
              const display = isUpper ? ch.toUpperCase() : ch;
              return (
                <button
                  key={ch}
                  type="button"
                  onClick={() => insertChar(display)}
                  className={keyBaseClass}
                >
                  {display}
                </button>
              );
            })}
            <button
              type="button"
              onClick={handleBackspace}
              aria-label="Backspace"
              className={`${modKeyClass} text-amber-300`}
            >
              <Delete className="h-5 w-5" />
            </button>
          </div>

          {/* Row 5: Symbols + Special + Space + Done */}
          <div className="flex-1 grid grid-cols-12 gap-1.5">
            <button
              type="button"
              onClick={() => setLayout('symbols')}
              className={`col-span-2 ${modKeyClass} text-[#38BDF8]`}
            >
              !@#
            </button>
            <button
              type="button"
              onClick={() => insertChar('-')}
              className={`col-span-1 ${keyBaseClass} font-mono`}
            >
              -
            </button>
            <button
              type="button"
              onClick={() => insertChar('_')}
              className={`col-span-1 ${keyBaseClass} font-mono`}
            >
              _
            </button>
            <button
              type="button"
              onClick={() => insertChar(' ')}
              className={`col-span-4 ${keyBaseClass} text-sm text-slate-300 gap-1.5`}
            >
              <Space className="h-4 w-4" />
              <span>Space</span>
            </button>
            <button
              type="button"
              onClick={() => insertChar('.')}
              className={`col-span-1 ${keyBaseClass} font-mono`}
            >
              .
            </button>
            <button
              type="button"
              onClick={() => insertChar('@')}
              className={`col-span-1 ${keyBaseClass} font-mono`}
            >
              @
            </button>
            <button
              type="button"
              onClick={() => onConfirm(value)}
              className="col-span-2 min-h-[48px] rounded-lg bg-[#38BDF8] text-[#0B0F14] font-semibold text-sm flex items-center justify-center active:scale-[0.97] transition-transform"
            >
              {confirmLabel}
            </button>
          </div>
        </div>
      ) : (
        <div className="flex-1 min-h-0 flex flex-col gap-1.5">
          {/* Row 1: Numbers */}
          <div className="flex-1 grid grid-cols-10 gap-1.5">
            {NUMBER_ROW.map((num) => (
              <button
                key={num}
                type="button"
                onClick={() => insertChar(num)}
                className={`${keyBaseClass} font-mono`}
              >
                {num}
              </button>
            ))}
          </div>

          {/* Row 2: !@#$%^&*() */}
          <div className="flex-1 grid grid-cols-10 gap-1.5">
            {SYM_ROW_1.map((ch) => (
              <button
                key={ch}
                type="button"
                onClick={() => insertChar(ch)}
                className={`${keyBaseClass} font-mono`}
              >
                {ch}
              </button>
            ))}
          </div>

          {/* Row 3: -_=+[]{}\| */}
          <div className="flex-1 grid grid-cols-10 gap-1.5">
            {SYM_ROW_2.map((ch) => (
              <button
                key={ch}
                type="button"
                onClick={() => insertChar(ch)}
                className={`${keyBaseClass} font-mono`}
              >
                {ch}
              </button>
            ))}
          </div>

          {/* Row 4: ;:'",.<>/? */}
          <div className="flex-1 grid grid-cols-10 gap-1.5">
            {SYM_ROW_3.map((ch) => (
              <button
                key={ch}
                type="button"
                onClick={() => insertChar(ch)}
                className={`${keyBaseClass} font-mono`}
              >
                {ch}
              </button>
            ))}
          </div>

          {/* Row 5: ABC + ` + ~ + Space + Backspace + Done */}
          <div className="flex-1 grid grid-cols-12 gap-1.5">
            <button
              type="button"
              onClick={() => setLayout('letters')}
              className={`col-span-2 ${modKeyClass} text-[#38BDF8]`}
            >
              ABC
            </button>
            <button
              type="button"
              onClick={() => insertChar('`')}
              className={`col-span-1 ${keyBaseClass} font-mono`}
            >
              `
            </button>
            <button
              type="button"
              onClick={() => insertChar('~')}
              className={`col-span-1 ${keyBaseClass} font-mono`}
            >
              ~
            </button>
            <button
              type="button"
              onClick={() => insertChar(' ')}
              className={`col-span-4 ${keyBaseClass} text-sm text-slate-300 gap-1.5`}
            >
              <Space className="h-4 w-4" />
              <span>Space</span>
            </button>
            <button
              type="button"
              onClick={handleBackspace}
              aria-label="Backspace"
              className={`col-span-2 ${modKeyClass} text-amber-300`}
            >
              <Delete className="h-5 w-5" />
            </button>
            <button
              type="button"
              onClick={() => onConfirm(value)}
              className="col-span-2 min-h-[48px] rounded-lg bg-[#38BDF8] text-[#0B0F14] font-semibold text-sm flex items-center justify-center active:scale-[0.97] transition-transform"
            >
              {confirmLabel}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
