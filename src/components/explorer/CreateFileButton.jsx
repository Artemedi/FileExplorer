import React, { useState, useRef, useEffect } from 'react';
import { useFileSystem } from '../../providers/FileSystemProvider';
import { useHistory } from '../../providers/HistoryProvider';
import { isArchivePath } from '../../utils/archivePaths';
import { showConfirm, showError } from '../../utils/NotificationSystem';
import Modal from '../common/Modal';
import Button from '../common/Button';
import './createFileButton.css';

/**
 * Component for creating new files and folders
 * @returns {React.ReactElement} Create file button component with dropdown
 */
const CreateFileButton = () => {
    const [isDropdownOpen, setIsDropdownOpen] = useState(false);
    const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);
    const [creationType, setCreationType] = useState(''); // 'file' or 'folder'
    const [itemName, setItemName] = useState('');
    const dropdownRef = useRef(null);
    const inputRef = useRef(null);

    const { createFile, createDirectory } = useFileSystem();
    const { currentPath } = useHistory();
    const currentPathRef = useRef(currentPath);
    currentPathRef.current = currentPath;

    /**
     * Sets up event listeners for custom create events
     */
    useEffect(() => {
        const handleCreateFile = () => {
            if (!currentPathRef.current) return;
            handleOptionClick('file');
        };

        const handleCreateFolder = () => {
            if (!currentPathRef.current) return;
            handleOptionClick('folder');
        };

        document.addEventListener('create-file', handleCreateFile);
        document.addEventListener('create-folder', handleCreateFolder);

        return () => {
            document.removeEventListener('create-file', handleCreateFile);
            document.removeEventListener('create-folder', handleCreateFolder);
        };
    }, []);

    /**
     * Toggles the dropdown menu
     */
    const toggleDropdown = () => {
        if (!currentPath || isArchivePath(currentPath)) return;
        setIsDropdownOpen(prev => !prev);
    };

    /**
     * Closes the dropdown menu
     */
    const closeDropdown = () => {
        setIsDropdownOpen(false);
    };

    /**
     * Handles clicking an option in the dropdown
     * @param {string} type - The type of item to create ('file' or 'folder')
     */
    const handleOptionClick = (type) => {
        if (!currentPathRef.current || isArchivePath(currentPathRef.current)) return;
        setCreationType(type);
        setItemName(getDefaultName(type));
        setIsCreateModalOpen(true);
        closeDropdown();

        // Focus input on next render
        setTimeout(() => {
            if (inputRef.current) {
                inputRef.current.focus();
                inputRef.current.select();
            }
        }, 0);
    };

    /**
     * Gets default name for new items
     * @param {string} type - The type of item ('file' or 'folder')
     * @returns {string} Default name for the item
     */
    const getDefaultName = (type) => {
        return type === 'file' ? 'New File.txt' : 'New Folder';
    };

    /**
     * Handles input field changes
     * @param {React.ChangeEvent<HTMLInputElement>} e - The change event
     */
    const handleNameChange = (e) => {
        setItemName(e.target.value);
    };

    /**
     * Handles creating the file or folder
     */
    const handleCreate = async () => {
        const trimmedName = itemName.trim();
        if (!trimmedName || !currentPath) return;

        try {
            let ok = true;
            if (creationType === 'file') {
                ok = await createFile(currentPath, trimmedName);
            } else if (creationType === 'folder') {
                ok = await createDirectory(currentPath, trimmedName);
            }

            if (ok !== false) {
                setIsCreateModalOpen(false);
                setItemName('');
            } else {
                showError(`Failed to create ${creationType}`);
            }
        } catch (error) {
            console.error('Failed to create item:', error);
            const message = error?.message || String(error);

            // Check for specific error types
            if (message.toLowerCase().includes('already exists')) {
                const shouldCreateCopy = await showConfirm(
                    `An item named "${trimmedName}" already exists. Would you like to create a copy instead?`,
                    'Item Already Exists'
                );

                if (shouldCreateCopy) {
                    const dotIndex = trimmedName.lastIndexOf('.');
                    const copyName = dotIndex > 0
                        ? `${trimmedName.slice(0, dotIndex)} - Copy${trimmedName.slice(dotIndex)}`
                        : `${trimmedName} - Copy`;
                    setItemName(copyName);
                    return; // Don't close modal, let user try again
                }
            } else {
                showError(`Failed to create ${creationType}: ${message}`);
            }
        }
    };

    /**
     * Handles form submission
     * @param {React.FormEvent} e - The form event
     */
    const handleSubmit = (e) => {
        e.preventDefault();
        handleCreate();
    };

    /**
     * Sets up click outside detection to close dropdown
     */
    useEffect(() => {
        const handleClickOutside = (event) => {
            if (
                dropdownRef.current &&
                !dropdownRef.current.contains(event.target)
            ) {
                closeDropdown();
            }
        };

        document.addEventListener('mousedown', handleClickOutside);

        return () => {
            document.removeEventListener('mousedown', handleClickOutside);
        };
    }, []);

    return (
        <>
            <div className="create-file-container" ref={dropdownRef}>
                <button
                    className="create-button"
                    onClick={toggleDropdown}
                    disabled={!currentPath || isArchivePath(currentPath)}
                    aria-label="Create new item"
                    aria-expanded={isDropdownOpen}
                    aria-haspopup="true"
                >
                    <span className="icon icon-plus"></span>
                    <span>New</span>
                    <span className="icon icon-chevron-down"></span>
                </button>

                {isDropdownOpen && (
                    <div className="create-dropdown">
                        <ul className="create-options">
                            <li>
                                <button
                                    className="create-option"
                                    onClick={() => handleOptionClick('file')}
                                >
                                    <span className="icon icon-file"></span>
                                    <span>Text File</span>
                                    <span className="shortcut">Ctrl+N</span>
                                </button>
                            </li>
                            <li>
                                <button
                                    className="create-option"
                                    onClick={() => handleOptionClick('folder')}
                                >
                                    <span className="icon icon-folder"></span>
                                    <span>Folder</span>
                                    <span className="shortcut">Ctrl+Shift+N</span>
                                </button>
                            </li>
                            <li className="create-divider"></li>
                            <li>
                                <button
                                    className="create-option"
                                    onClick={() => {
                                        document.dispatchEvent(new CustomEvent('open-templates'));
                                        closeDropdown();
                                    }}
                                >
                                    <span className="icon icon-template"></span>
                                    <span>From Template...</span>
                                </button>
                            </li>
                        </ul>
                    </div>
                )}
            </div>

            <Modal
                isOpen={isCreateModalOpen}
                onClose={() => setIsCreateModalOpen(false)}
                title={`Create New ${creationType === 'file' ? 'File' : 'Folder'}`}
                size="sm"
                footer={
                    <>
                        <Button
                            variant="ghost"
                            onClick={() => setIsCreateModalOpen(false)}
                        >
                            Cancel
                        </Button>
                        <Button
                            type="submit"
                            variant="primary"
                            disabled={!itemName.trim()}
                            onClick={handleCreate}
                        >
                            Create
                        </Button>
                    </>
                }
            >
                <form onSubmit={handleSubmit}>
                    <div className="form-group">
                        <label htmlFor="item-name">
                            {creationType === 'file' ? 'File name:' : 'Folder name:'}
                        </label>
                        <input
                            ref={inputRef}
                            type="text"
                            id="item-name"
                            value={itemName}
                            onChange={handleNameChange}
                            className="input"
                            placeholder={`Enter ${creationType} name`}
                        />
                        <div className="input-hint">
                            {creationType === 'file'
                                ? 'Include the file extension (e.g., .txt, .md, .json)'
                                : 'Choose a descriptive name for your folder'
                            }
                        </div>
                    </div>
                </form>
            </Modal>
        </>
    );
};

export default CreateFileButton;