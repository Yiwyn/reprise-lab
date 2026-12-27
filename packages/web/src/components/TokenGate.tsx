import { useState, type FormEvent } from "react";
import { Button, Card, Input, Label } from "@heroui/react";
import { KeyRound } from "lucide-react";
import { zh } from "../i18n/zh";
import { AlertBox } from "./ui";

export function TokenGate({ onSubmit }: { onSubmit: (token: string) => void }) {
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const token = value.trim();
    if (!token) {
      setError("请输入访问令牌");
      return;
    }
    setError(null);
    onSubmit(token);
  };

  return (
    <div className="flex h-full items-center justify-center bg-background px-4">
      <form onSubmit={submit} className="w-full max-w-sm">
        <Card className="gap-4 p-6">
          <div className="flex items-center gap-3">
            <span className="flex h-10 w-10 items-center justify-center rounded-2xl bg-accent-soft text-accent-soft-foreground">
              <KeyRound size={18} />
            </span>
            <div>
              <h1 className="text-base font-semibold text-foreground">{zh.tokenTitle}</h1>
              <p className="mt-0.5 text-xs text-muted">{zh.tokenHint}</p>
            </div>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="token-input">{zh.tokenPlaceholder}</Label>
            <Input
              id="token-input"
              type="password"
              data-testid="token-input"
              autoFocus
              fullWidth
              value={value}
              onChange={(e) => {
                setValue(e.target.value);
                if (error) setError(null);
              }}
              placeholder={zh.tokenPlaceholder}
            />
          </div>
          {error && <AlertBox status="danger">{error}</AlertBox>}
          <Button type="submit" variant="primary" fullWidth data-testid="token-submit">
            {zh.tokenSubmit}
          </Button>
        </Card>
      </form>
    </div>
  );
}
