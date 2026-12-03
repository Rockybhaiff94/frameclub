import { Crown, Users, X } from 'lucide-react';
import type { RoomParticipantInfo } from '../types';
import { resolveProxiedPath } from '../lib/discord';

interface MembersSidePanelProps {
  open: boolean;
  onClose: () => void;
  participants: RoomParticipantInfo[];
  hostUserId: number;
  currentUserId: number;
  isPlaying: boolean;
  variant?: 'dark' | 'light';
}

function getParticipantStatusInfo(
  p: RoomParticipantInfo,
  isPlaying: boolean
): { label: string; dotClass: string; textClass: string } {
  if (p.online) {
    return isPlaying
      ? { label: 'Watching', dotClass: 'bg-[#2B9348]', textClass: 'text-[#2B9348]' }
      : { label: 'Connected', dotClass: 'bg-[#F4B83A]', textClass: 'text-[#F4B83A]' };
  }
  if (p.status === 'joined') {
    return { label: 'Reconnecting', dotClass: 'bg-[#F4B83A]/70', textClass: 'text-[#F4B83A]' };
  }
  return { label: 'Disconnected', dotClass: 'bg-[#78716C]', textClass: 'text-[#78716C]' };
}

export function MembersSidePanel({
  open,
  onClose,
  participants,
  hostUserId,
  currentUserId,
  isPlaying,
  variant = 'dark',
}: MembersSidePanelProps) {
  const activeMembers = participants.filter((p) => p.status === 'joined');
  const count = activeMembers.length;

  const gridColsClass =
    count <= 1
      ? 'grid-cols-1'
      : count <= 4
        ? 'grid-cols-2'
        : 'grid-cols-2 sm:grid-cols-4';

  const isDark = variant === 'dark';

  return (
    <aside
      aria-label="Watching now members panel"
      aria-hidden={!open}
      onClick={(e) => e.stopPropagation()}
      className={`fixed inset-y-0 right-0 z-50 flex w-full max-w-[420px] flex-col transition-transform duration-300 ease-out ${
        open ? 'translate-x-0' : 'pointer-events-none translate-x-full'
      } ${
        isDark
          ? 'border-l-2 border-[#09090B] bg-[#121217]/95 text-[#FFFDF8] shadow-[-6px_0_28px_rgba(0,0,0,0.65)] backdrop-blur-xl'
          : 'border-l-2 border-[#1C1917] bg-[#FAF6EE] text-[#1C1917] shadow-[-6px_0_24px_rgba(28,25,23,0.18)]'
      }`}
    >
      <div
        className={`flex items-center justify-between border-b px-4 py-3.5 ${
          isDark ? 'border-white/10' : 'border-[#1C1917]/15 bg-[#FFFDF8]'
        }`}
      >
        <div className="flex items-center gap-2">
          <Users className="h-4 w-4 text-[#E04332]" aria-hidden="true" />
          <h2 className="font-display text-sm font-bold">Watching Now</h2>
          <span
            className={`rounded-full border px-2 py-0.5 text-[11px] font-bold tabular-nums ${
              isDark
                ? 'border-[#09090B] bg-[#24242E] text-[#F4B83A]'
                : 'border-[#1C1917] bg-[#F4B83A]/35 text-[#1C1917]'
            }`}
          >
            {count}
          </span>
        </div>

        <button
          type="button"
          onClick={onClose}
          aria-label="Close members panel"
          className={`inline-flex h-8 w-8 items-center justify-center rounded-lg border-2 transition ${
            isDark
              ? 'border-[#09090B] bg-[#24242E] text-[#FFFDF8] hover:bg-[#323240]'
              : 'border-[#1C1917] bg-[#FFFDF8] text-[#1C1917] hover:bg-[#F3ECDE]'
          }`}
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-4">
        {count === 0 ? (
          <p className={`py-8 text-center text-xs ${isDark ? 'text-white/60' : 'text-[#57534E]'}`}>
            No active viewers in this watch party yet.
          </p>
        ) : (
          <div className={`grid gap-2.5 ${gridColsClass}`}>
            {activeMembers.map((p) => {
              const isHost = p.userId === hostUserId || p.role === 'host';
              const isSelf = p.userId === currentUserId;
              const statusInfo = getParticipantStatusInfo(p, isPlaying);

              return (
                <div
                  key={p.userId}
                  className={`flex flex-col items-center justify-between rounded-xl border-2 text-center transition ${
                    count === 1 ? 'p-5' : 'p-2.5'
                  } ${
                    isDark
                      ? 'border-[#09090B] bg-[#1D1D25] shadow-[2px_2px_0px_#09090B]'
                      : 'border-[#1C1917] bg-[#FFFDF8] shadow-[2px_2px_0px_#1C1917]'
                  }`}
                >
                  <div className="relative">
                    {p.avatarUrl ? (
                      <img
                        src={resolveProxiedPath(p.avatarUrl)}
                        alt={p.displayName}
                        className={`rounded-xl border-2 object-cover ${
                          count === 1 ? 'h-16 w-16' : 'h-10 w-10'
                        } ${isDark ? 'border-[#09090B]' : 'border-[#1C1917]'}`}
                      />
                    ) : (
                      <div
                        className={`flex items-center justify-center rounded-xl border-2 font-display font-bold ${
                          count === 1 ? 'h-16 w-16 text-lg' : 'h-10 w-10 text-xs'
                        } ${
                          isDark
                            ? 'border-[#09090B] bg-[#2D2D38] text-[#FFFDF8]'
                            : 'border-[#1C1917] bg-[#F3ECDE] text-[#1C1917]'
                        }`}
                      >
                        {p.displayName.slice(0, 2).toUpperCase()}
                      </div>
                    )}

                    {isHost && (
                      <span
                        title="Room Host"
                        className="absolute -right-1.5 -top-1.5 inline-flex h-5 w-5 items-center justify-center rounded-full border border-[#09090B] bg-[#F4B83A] text-[#1C1917]"
                      >
                        <Crown className="h-3 w-3" aria-hidden="true" />
                      </span>
                    )}
                  </div>

                  <p
                    className={`mt-2 w-full truncate font-bold ${
                      count === 1 ? 'text-sm' : 'text-[11px]'
                    }`}
                    title={p.displayName}
                  >
                    {p.displayName}
                    {isSelf ? ' (You)' : ''}
                  </p>

                  <div className="mt-1 flex items-center justify-center gap-1">
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${statusInfo.dotClass}`}
                      aria-hidden="true"
                    />
                    <span className={`text-[10px] font-semibold ${statusInfo.textClass}`}>
                      {statusInfo.label}
                    </span>
                  </div>

                  {isHost && (
                    <span className="mt-1.5 rounded-full border border-[#09090B]/30 bg-[#F4B83A]/20 px-2 py-0.5 text-[9px] font-extrabold uppercase tracking-wider text-[#F4B83A]">
                      Host
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </aside>
  );
}
