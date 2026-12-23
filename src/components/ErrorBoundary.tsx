import React, { Component, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle, RefreshCw, Home, RotateCcw, ChevronDown, ChevronUp, WifiOff } from "lucide-react";
import { classifySupabaseError } from "@/lib/supabaseQuery";
import { attemptChunkLoadRecovery } from "@/services/serviceWorkerRegistration";

interface FallbackRenderProps {
  error: Error | null;
  resetErrorBoundary: () => void;
}

interface Props {
  children: ReactNode;
  fallback?: ReactNode;
  fallbackRender?: (props: FallbackRenderProps) => ReactNode;
  name?: string;
  onRetry?: () => void;
}

interface State {
  hasError: boolean;
  error: Error | null;
  errorInfo: ErrorInfo | null;
  showDetails: boolean;
}

export class ErrorBoundary extends Component<Props, State> {
  public state: State = {
    hasError: false,
    error: null,
    errorInfo: null,
    showDetails: false,
  };

  public static getDerivedStateFromError(error: Error): State {
    return {
      hasError: true,
      error,
      errorInfo: null,
      showDetails: false,
    };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error(`[ErrorBoundary${this.props.name ? `:${this.props.name}` : ""}] Uncaught error:`, error, errorInfo);
    // [PWA-01] Automatically recover from stale chunk loads after a new deployment
    if (attemptChunkLoadRecovery(error)) {
      return;
    }
    this.setState({ error, errorInfo });
  }

  private handleReset = () => {
    this.setState({
      hasError: false,
      error: null,
      errorInfo: null,
      showDetails: false,
    });
    this.props.onRetry?.();
  };

  private handleReload = () => {
    window.location.reload();
  };

  private handleGoHome = () => {
    this.setState({ hasError: false, error: null, errorInfo: null, showDetails: false });
    window.location.hash = "/dashboard";
  };

  private handleClearAndRestart = () => {
    try {
      // Clear session/cache keys but keep vital data if possible
      sessionStorage.clear();
    } catch (e) {
      console.warn("Storage clear notice:", e);
    }
    window.location.href = "/";
  };

  public render() {
    if (this.state.hasError) {
      if (this.props.fallbackRender) {
        return this.props.fallbackRender({
          error: this.state.error,
          resetErrorBoundary: this.handleReset,
        });
      }
      if (this.props.fallback) {
        return this.props.fallback;
      }

      const errorMessage = this.state.error?.message || "An unexpected error occurred";
      const classified = classifySupabaseError(this.state.error);
      const isNetworkIssue =
        classified.kind === "offline" ||
        classified.kind === "timeout" ||
        classified.kind === "cors_or_network" ||
        /loading chunk|dynamically imported module/i.test(errorMessage);
      const isScopedPage = Boolean(this.props.name?.startsWith("Page:"));

      return (
        <div
          className={`${
            isScopedPage ? "min-h-[60vh]" : "min-h-screen"
          } w-full flex items-center justify-center p-4 bg-background text-foreground`}
        >
          <div className="w-full max-w-lg bg-card border border-border/80 rounded-2xl shadow-xl p-6 md:p-8 space-y-6 text-center">
            {/* Header Icon */}
            <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-2xl bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/20 shadow-inner">
              {isNetworkIssue ? (
                <WifiOff className="h-8 w-8 animate-pulse" />
              ) : (
                <AlertTriangle className="h-8 w-8 animate-pulse" />
              )}
            </div>

            {/* Title & Description */}
            <div className="space-y-2">
              <h2 className="text-xl md:text-2xl font-bold tracking-tight text-foreground">
                {isNetworkIssue ? "Connection Issue Detected" : "Something went wrong"}
              </h2>
              <p className="text-sm text-muted-foreground">
                {isNetworkIssue
                  ? `${classified.userMessage} (${classified.userMessageBn})`
                  : "একটি অপ্রত্যাশিত সমস্যা দেখা দিয়েছে। অনুগ্রহ করে আবার চেষ্টা করুন বা অ্যাপলিকেশনটি রিলোড করুন।"}
              </p>
            </div>

            {/* Error Message Summary */}
            <div className="rounded-lg bg-muted/60 p-3 text-left border border-border/60">
              <p className="text-xs font-mono text-destructive break-words line-clamp-3">
                {errorMessage}
              </p>
            </div>

            {/* Technical Details Accordion */}
            {this.state.error && (
              <div className="text-left">
                <button
                  type="button"
                  onClick={() => this.setState((prev) => ({ showDetails: !prev.showDetails }))}
                  className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground font-medium transition-colors"
                >
                  {this.state.showDetails ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                  {this.state.showDetails ? "Hide error details" : "Show technical details"}
                </button>
                {this.state.showDetails && (
                  <div className="mt-2 max-h-48 overflow-y-auto rounded-md bg-muted/80 p-3 text-[11px] font-mono text-muted-foreground border border-border/40 whitespace-pre-wrap select-all">
                    <p className="font-semibold text-foreground mb-1">{this.state.error.toString()}</p>
                    {this.state.errorInfo?.componentStack || this.state.error.stack}
                  </div>
                )}
              </div>
            )}

            {/* Action Buttons */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-2">
              <button
                type="button"
                onClick={this.handleReset}
                className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground shadow hover:bg-primary/90 transition-colors"
              >
                <RefreshCw className="h-4 w-4" />
                Retry Now
              </button>
              <button
                type="button"
                onClick={this.handleReload}
                className="w-full inline-flex items-center justify-center gap-2 rounded-xl border border-input bg-background px-4 py-2.5 text-sm font-medium hover:bg-accent hover:text-accent-foreground transition-colors"
              >
                <RotateCcw className="h-4 w-4" />
                Reload App
              </button>
              <button
                type="button"
                onClick={this.handleGoHome}
                className="w-full inline-flex items-center justify-center gap-2 rounded-xl border border-input bg-background px-4 py-2.5 text-sm font-medium hover:bg-accent hover:text-accent-foreground transition-colors"
              >
                <Home className="h-4 w-4" />
                Dashboard
              </button>
            </div>

            <div className="pt-1 border-t border-border/40">
              <button
                type="button"
                onClick={this.handleClearAndRestart}
                className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-destructive transition-colors"
              >
                <RotateCcw className="h-3 w-3" />
                Clear Session & Restart
              </button>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
