"use client";
// Un créneau de la grille du planning (T74). Deux créneaux qui se chevauchent
// partagent la largeur du jour : un nom long y est coupé. C'est donc un vrai
// bouton (souris, toucher, clavier) : il prend toute la largeur de SON jour et la
// hauteur qu'il faut pour montrer le nom entier ; un second appui, Échap ou
// passer à autre chose le referme. Rien d'autre ne bouge dans la page.
// Safari ne donne pas le focus à un bouton touché (T75b) : l'appui ailleurs et
// Échap sont donc écoutés sur la page, tant que le créneau est ouvert.
import { useEffect, useRef, useState, type CSSProperties } from "react";

/** Hauteur minimale (rem) : un créneau très court ou de durée nulle reste visible. */
const MIN_BLOCK_REM = 1.25;

export interface GridBlockProps {
  /** Texte complet pour les lecteurs d'écran. */
  label: string;
  name: string;
  hours: string;
  kind: string;
  colorIndex: number;
  colorClass: string;
  /** Place dans la colonne du jour : haut et hauteur (rem), couloir et nombre de couloirs. */
  top: number;
  height: number;
  lane: number;
  laneCount: number;
  /** Hauteur de la colonne (rem) : un créneau du bas s'agrandit vers le haut. */
  columnHeight: number;
}

/** Place du créneau : dans son couloir, ou ouvert sur toute la largeur du jour. */
export function gridBlockStyle(b: Pick<GridBlockProps, "top" | "height" | "lane" | "laneCount" | "columnHeight">, open: boolean): CSSProperties {
  const height = `max(${b.height}rem, ${MIN_BLOCK_REM}rem)`;
  if (!open) {
    const width = 100 / b.laneCount;
    return { top: `${b.top}rem`, height, left: `calc(${b.lane * width}% + 1px)`, width: `calc(${width}% - 2px)` };
  }
  const size = { minHeight: height, left: "1px", width: "calc(100% - 2px)" };
  const below = b.columnHeight - b.top - b.height;
  return below < b.top ? { bottom: `${below}rem`, ...size } : { top: `${b.top}rem`, ...size };
}

export function GridBlock(b: GridBlockProps) {
  const [open, setOpen] = useState(false);
  const block = useRef<HTMLDivElement>(null);
  /** Ouvert au début de l'appui ? Sous Safari, l'appui peut d'abord retirer le focus (donc refermer). */
  const openAtPress = useRef<boolean | null>(null);
  useEffect(() => {
    if (!open) return;
    const elsewhere = (event: PointerEvent) => {
      if (!block.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", elsewhere, true);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", elsewhere, true);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);
  return (
    <div
      ref={block}
      role="listitem"
      data-testid="bloc-planning"
      data-kind={b.kind}
      data-color={b.colorIndex}
      className={`absolute flex overflow-hidden rounded-md border-l-4 text-xs leading-tight text-prune-noir has-focus-visible:outline-2 has-focus-visible:outline-offset-1 has-focus-visible:outline-prune-noir ${open ? "z-20 shadow-lg ring-1 ring-prune-noir" : ""} ${b.colorClass}`}
      style={gridBlockStyle(b, open)}
    >
      <button
        type="button"
        aria-expanded={open}
        onPointerDown={() => {
          openAtPress.current = open;
        }}
        onClick={(event) => {
          // Clavier ou lecteur d'écran (`detail` 0) : aucun appui avant ce clic. Un appui resté
          // sans clic (défilement, souris relâchée ailleurs) ne doit donc pas compter.
          setOpen(!(event.detail === 0 ? open : (openAtPress.current ?? open)));
          openAtPress.current = null;
        }}
        onBlur={() => setOpen(false)}
        className="flex min-w-0 flex-1 cursor-pointer flex-col items-stretch justify-start px-1.5 py-0.5 text-left focus:outline-none"
      >
        <span className="sr-only">{b.label}</span>
        <span aria-hidden="true" className="block font-semibold wrap-anywhere">
          {b.name}
        </span>
        <span aria-hidden="true" className="block">
          {b.hours}
        </span>
      </button>
    </div>
  );
}
