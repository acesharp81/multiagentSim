import { useEffect, useRef, useState } from 'react';

import type { WorkspaceFolder } from '../hooks/useExtensionMessages.js';
import { isBrowserRuntime } from '../runtime.js';
import { transport } from '../transport/index.js';
import { Button } from './ui/Button.js';
import { Dropdown, DropdownItem } from './ui/Dropdown.js';

interface BottomToolbarProps {
  isEditMode: boolean;
  onOpenClaude: () => void;
  onOpenOpenRouter: () => void;
  onRunComplaintDemo: () => void;
  onToggleEditMode: () => void;
  isSettingsOpen: boolean;
  onToggleSettings: () => void;
  workspaceFolders: WorkspaceFolder[];
  openRouterApiKeyConfigured: boolean;
}

export function BottomToolbar({
  isEditMode,
  onOpenClaude,
  onOpenOpenRouter,
  onRunComplaintDemo,
  onToggleEditMode,
  isSettingsOpen,
  onToggleSettings,
  workspaceFolders,
  openRouterApiKeyConfigured,
}: BottomToolbarProps) {
  const [isFolderPickerOpen, setIsFolderPickerOpen] = useState(false);
  const [isBypassMenuOpen, setIsBypassMenuOpen] = useState(false);
  const [openRouterApiKey, setOpenRouterApiKey] = useState('');
  const [openRouterSaved, setOpenRouterSaved] = useState(false);
  const folderPickerRef = useRef<HTMLDivElement>(null);
  const pendingBypassRef = useRef(false);

  useEffect(() => {
    if (!isFolderPickerOpen && !isBypassMenuOpen) return;
    const handleClick = (e: MouseEvent) => {
      if (folderPickerRef.current && !folderPickerRef.current.contains(e.target as Node)) {
        setIsFolderPickerOpen(false);
        setIsBypassMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [isFolderPickerOpen, isBypassMenuOpen]);

  const hasMultipleFolders = workspaceFolders.length > 1;

  const handleAgentClick = () => {
    setIsBypassMenuOpen(false);
    pendingBypassRef.current = false;
    if (hasMultipleFolders) {
      setIsFolderPickerOpen((v) => !v);
    } else {
      onOpenClaude();
    }
  };

  const handleAgentHover = () => {
    if (!isFolderPickerOpen) {
      setIsBypassMenuOpen(true);
    }
  };

  const handleAgentLeave = () => {
    if (!isFolderPickerOpen) {
      setIsBypassMenuOpen(false);
    }
  };

  const handleFolderSelect = (folder: WorkspaceFolder) => {
    setIsFolderPickerOpen(false);
    const bypassPermissions = pendingBypassRef.current;
    pendingBypassRef.current = false;
    transport.send({ type: 'launchAgent', folderPath: folder.path, bypassPermissions });
  };

  const handleBypassSelect = (bypassPermissions: boolean) => {
    setIsBypassMenuOpen(false);
    if (hasMultipleFolders) {
      pendingBypassRef.current = bypassPermissions;
      setIsFolderPickerOpen(true);
    } else {
      transport.send({ type: 'launchAgent', bypassPermissions });
    }
  };

  const saveOpenRouterApiKey = () => {
    const apiKey = openRouterApiKey.trim();
    if (!apiKey) return;
    transport.send({ type: 'setOpenRouterApiKey', apiKey });
    setOpenRouterApiKey('');
    setOpenRouterSaved(true);
    window.setTimeout(() => setOpenRouterSaved(false), 1800);
  };

  return (
    <div className="absolute bottom-10 left-10 z-20 flex flex-col gap-3">
      <div className="pixel-panel p-4">
        <div className="flex items-center gap-3">
          <span className="shrink-0 text-xs text-text-muted">API Key:</span>
          <input
            type="password"
            value={openRouterApiKey}
            onChange={(e) => {
              setOpenRouterApiKey(e.target.value);
              setOpenRouterSaved(false);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                saveOpenRouterApiKey();
              }
            }}
            className="h-12 w-192 bg-bg text-text border-2 border-border px-3 text-xs outline-none"
            placeholder={
              openRouterApiKeyConfigured ? 'OpenRouter API key saved' : 'Enter OpenRouter API key'
            }
            autoComplete="off"
          />
          <Button
            variant="accent"
            size="sm"
            onClick={saveOpenRouterApiKey}
            disabled={!openRouterApiKey.trim()}
            title="Save OpenRouter API key"
          >
            Save
          </Button>
          <span className="min-w-32 text-2xs text-text-muted">
            {openRouterSaved ? 'Saved' : openRouterApiKeyConfigured ? 'Configured' : 'Not set'}
          </span>
        </div>
      </div>

      <div className="flex items-center gap-4 pixel-panel p-4">
        {!isBrowserRuntime && (
          <div
            ref={folderPickerRef}
            className="relative"
            onMouseEnter={handleAgentHover}
            onMouseLeave={handleAgentLeave}
          >
            <Button
              variant="accent"
              onClick={handleAgentClick}
              className={
                isFolderPickerOpen || isBypassMenuOpen
                  ? 'bg-accent-bright'
                  : 'bg-accent hover:bg-accent-bright'
              }
            >
              + Agent
            </Button>
            <Dropdown isOpen={isBypassMenuOpen}>
              <DropdownItem onClick={() => handleBypassSelect(true)}>
                Skip permissions mode <span className="text-2xs text-warning">!</span>
              </DropdownItem>
            </Dropdown>
            <Dropdown isOpen={isFolderPickerOpen} className="min-w-128">
              {workspaceFolders.map((folder) => (
                <DropdownItem
                  key={folder.path}
                  onClick={() => handleFolderSelect(folder)}
                  className="text-base"
                >
                  {folder.name}
                </DropdownItem>
              ))}
            </Dropdown>
          </div>
        )}
        <Button variant="accent" onClick={onOpenOpenRouter} title="Launch OpenRouter agent">
          + OpenRouter
        </Button>
        <Button variant="accent" onClick={onRunComplaintDemo} title="Run complaint supervisor demo">
          Complaint Demo
        </Button>
        <Button
          variant={isEditMode ? 'active' : 'default'}
          onClick={onToggleEditMode}
          title="Edit office layout"
        >
          Layout
        </Button>
        <Button
          variant={isSettingsOpen ? 'active' : 'default'}
          onClick={onToggleSettings}
          title="Settings"
        >
          Settings
        </Button>
      </div>
    </div>
  );
}
