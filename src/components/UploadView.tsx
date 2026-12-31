import React, { useRef, useState } from 'react';
import { Upload, FileSpreadsheet, ArrowRight, ShieldCheck } from 'lucide-react';
import { SAMPLE_DATASETS, type SampleDatasetSpec } from '../lib/sampleDatasets';

interface UploadViewProps {
  onFileSelected: (file: File) => void;
  onLoadSample: (sample: SampleDatasetSpec) => void;
  parseError: string | null;
}

export function UploadView({ onFileSelected, onLoadSample, parseError }: UploadViewProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);

  const handleFiles = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    onFileSelected(files[0]);
  };

  return (
    <div className="max-w-[1160px] mx-auto px-6 py-12">
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-10 items-stretch">
        <div className="lg:col-span-6 flex flex-col justify-center">
          <p className="text-xs font-mono text-[#475569] mb-3">
            Read-only tabular analysis workbench
          </p>
          <h1 className="text-[clamp(2rem,3.4vw,2.9rem)] leading-[1.1] font-bold tracking-tight text-[#0F172A] mb-4">
            Inspect, audit, and question your CSV data.
          </h1>
          <p className="text-[15px] leading-[1.65] text-[#475569] max-w-[54ch] mb-8">
            Upload any CSV or TSV file to profile schemas, flag missing values and statistical outliers, generate non-destructive cleaning proposals, inspect correlations and charts, ask grounded questions with exact metric citations, and export a complete Markdown report.
          </p>

          <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-xs text-[#64748B] border-t border-[#E2E8F0] pt-5">
            <span className="inline-flex items-center gap-1.5">
              <ShieldCheck className="w-3.5 h-3.5 text-[#15803D]" />
              Raw uploads stay read-only in browser memory
            </span>
            <span aria-hidden="true">·</span>
            <span>CSV &amp; TSV supported</span>
            <span aria-hidden="true">·</span>
            <span>Optional Google sign-in for run history</span>
          </div>
        </div>

        <div className="lg:col-span-6 flex flex-col">
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragging(false);
              handleFiles(e.dataTransfer.files);
            }}
            onClick={() => inputRef.current?.click()}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                inputRef.current?.click();
              }
            }}
            className={`flex-1 min-h-[290px] rounded-xl border-2 border-dashed transition-colors cursor-pointer flex flex-col items-center justify-center text-center p-8 bg-white ${
              dragging
                ? 'border-[#1D4ED8] bg-[#EFF6FF]/60'
                : 'border-[#CBD5E1] hover:border-[#64748B]'
            }`}
          >
            <input
              ref={inputRef}
              type="file"
              accept=".csv,.tsv,.txt,text/csv,text/tab-separated-values"
              className="hidden"
              onChange={(e) => {
                handleFiles(e.target.files);
                e.target.value = '';
              }}
            />
            <div className="w-11 h-11 rounded-lg bg-[#F1F5F9] flex items-center justify-center mb-4">
              <Upload className="w-5 h-5 text-[#1D4ED8]" />
            </div>
            <h2 className="text-base font-semibold text-[#0F172A] mb-1.5">
              Drop a CSV file here or browse
            </h2>
            <p className="text-sm text-[#64748B] max-w-[36ch] mb-5">
              Parsed locally in your browser with automatic delimiter detection and immutable row snapshots.
            </p>
            <span className="px-4 py-2 rounded-lg bg-[#1D4ED8] text-white text-sm font-medium hover:bg-[#1E40AF] transition-colors whitespace-nowrap shrink-0">
              Select File
            </span>
          </div>

          {parseError && (
            <div
              role="alert"
              className="mt-3 rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-4 py-3 text-sm text-[#991B1B]"
            >
              {parseError}
            </div>
          )}
        </div>
      </div>

      <section className="mt-14 pt-8 border-t border-[#E2E8F0]">
        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-2 mb-5">
          <div>
            <h2 className="text-lg font-semibold text-[#0F172A]">Try a sample dataset</h2>
            <p className="text-sm text-[#64748B]">
              Pre-built tabular datasets with realistic missing values, correlations, and outliers.
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
          {SAMPLE_DATASETS.map((sample) => (
            <button
              key={sample.id}
              type="button"
              onClick={() => onLoadSample(sample)}
              className="group text-left bg-white border border-[#E2E8F0] hover:border-[#94A3B8] rounded-xl p-5 transition-colors flex flex-col justify-between gap-4 cursor-pointer"
            >
              <div>
                <div className="flex items-center justify-between gap-3 mb-2">
                  <div className="flex items-center gap-2.5">
                    <FileSpreadsheet className="w-4 h-4 text-[#475569]" />
                    <h3 className="text-[15px] font-semibold text-[#0F172A]">{sample.title}</h3>
                  </div>
                  <span className="font-mono text-xs text-[#64748B] whitespace-nowrap">
                    {sample.filename}
                  </span>
                </div>
                <p className="text-sm leading-relaxed text-[#475569]">{sample.summary}</p>
              </div>
              <div className="flex items-center gap-1.5 text-sm font-medium text-[#1D4ED8]">
                <span>Load dataset</span>
                <ArrowRight className="w-3.5 h-3.5 transition-transform group-hover:translate-x-0.5" />
              </div>
            </button>
          ))}
        </div>
      </section>

      <section className="mt-12 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6 pt-8 border-t border-[#E2E8F0]">
        <div>
          <p className="font-mono text-xs text-[#64748B] mb-1">01</p>
          <h3 className="text-sm font-semibold text-[#0F172A] mb-1">Schema Preview</h3>
          <p className="text-sm text-[#475569]">
            Automatic type inference, missingness percentages, unique cardinality, and sortable raw row preview.
          </p>
        </div>
        <div>
          <p className="font-mono text-xs text-[#64748B] mb-1">02</p>
          <h3 className="text-sm font-semibold text-[#0F172A] mb-1">Agentic Audit</h3>
          <p className="text-sm text-[#475569]">
            Detects duplicates, IQR/Z-score outliers, skew, and proposes cleaning steps with Python and SQL code.
          </p>
        </div>
        <div>
          <p className="font-mono text-xs text-[#64748B] mb-1">03</p>
          <h3 className="text-sm font-semibold text-[#0F172A] mb-1">Interactive Charts</h3>
          <p className="text-sm text-[#475569]">
            Histograms, correlation heatmap, regression scatter plots, category bars, and quantile range visuals.
          </p>
        </div>
        <div>
          <p className="font-mono text-xs text-[#64748B] mb-1">04</p>
          <h3 className="text-sm font-semibold text-[#0F172A] mb-1">Grounded Q&amp;A &amp; Report</h3>
          <p className="text-sm text-[#475569]">
            Ask analytical questions citing exact columns and metrics, then download a formatted Markdown report.
          </p>
        </div>
      </section>
    </div>
  );
}
