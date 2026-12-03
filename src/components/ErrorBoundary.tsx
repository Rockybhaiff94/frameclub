import { Component, type ErrorInfo, type ReactNode } from 'react';

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  public state: ErrorBoundaryState = {
    hasError: false,
    message: '',
  };

  public static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      message: error?.message || 'An unexpected rendering error occurred.',
    };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error('Frame Club UI error boundary caught:', error, errorInfo);
  }

  public render() {
    if (this.state.hasError) {
      return (
        <div className="flex min-h-screen flex-col items-center justify-center bg-[#FAF6EE] px-6 text-center text-[#1C1917]">
          <div className="paper-panel max-w-md rounded-2xl p-8">
            <p className="font-display text-xl font-extrabold text-[#1C1917]">
              Watch Party hit a rendering hiccup
            </p>
            <p className="mt-2 text-sm text-[#57534E]">
              {this.state.message}
            </p>
            <button
              type="button"
              onClick={() => {
                this.setState({ hasError: false, message: '' });
                window.location.reload();
              }}
              className="paper-btn-primary mt-5 rounded-xl px-5 py-2.5 text-sm font-bold"
            >
              Reload Watch Party
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
