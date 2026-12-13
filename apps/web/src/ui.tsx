import * as DialogPrimitive from "@radix-ui/react-dialog";
import { Slot } from "@radix-ui/react-slot";
import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";
import { X } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

function cn(...values: ClassValue[]) { return twMerge(clsx(values)); }

export function Button({ className, asChild, ...props }: ComponentProps<"button"> & { asChild?: boolean }) {
  const Component = asChild ? Slot : "button";
  return <Component data-slot="button" className={cn("button shrink-0", className)} {...props} />;
}

export function Dialog({ name, open, close, children }: { name: string; open: boolean; close: () => void; children: ReactNode }) {
  return <DialogPrimitive.Root open={open} onOpenChange={value => { if (!value) close(); }}>
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay data-slot="dialog-overlay" className="overlay" />
      <DialogPrimitive.Content data-slot="dialog-content" className="dialog" aria-describedby={undefined}>
        <div className="dialog-head">
          <DialogPrimitive.Title data-slot="dialog-title">{name}</DialogPrimitive.Title>
          <DialogPrimitive.Close asChild><Button className="icon" title="Close" aria-label="Close"><X size={18} /></Button></DialogPrimitive.Close>
        </div>
        {children}
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  </DialogPrimitive.Root>;
}
