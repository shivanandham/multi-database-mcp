#!/usr/bin/env node

import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { Client } from 'pg';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load database configuration
const configPath = path.join(__dirname, 'databases.json');
const databases = JSON.parse(fs.readFileSync(configPath, 'utf8'));

class MultiDatabaseMCPServer {
  constructor() {
    this.server = new Server(
      {
        name: 'multi-database-mcp',
        version: '1.0.0',
      },
      {
        capabilities: {
          tools: {},
        },
      }
    );

    this.currentDatabase = null;
    this.connections = new Map();
    
    this.setupHandlers();
  }

  setupHandlers() {
    // List available tools
    this.server.setRequestHandler(ListToolsRequestSchema, async () => {
      return {
        tools: [
          {
            name: 'list_databases',
            description: 'List all available databases',
            inputSchema: {
              type: 'object',
              properties: {},
            },
          },
          {
            name: 'switch_database',
            description: 'Switch to a different database. Can auto-detect project databases from .cursor/database.json',
            inputSchema: {
              type: 'object',
              properties: {
                database_name: {
                  type: 'string',
                  description: 'Name of the database to switch to (optional - will auto-detect from workspace if not provided)',
                },
                workspace_path: {
                  type: 'string',
                  description: 'Path to workspace to check for .cursor/database.json (optional - defaults to current directory)',
                },
              },
              required: [],
            },
          },
          {
            name: 'get_current_database',
            description: 'Get the currently active database',
            inputSchema: {
              type: 'object',
              properties: {},
            },
          },
          {
            name: 'query_database',
            description: 'Execute a SQL query on the current database',
            inputSchema: {
              type: 'object',
              properties: {
                sql: {
                  type: 'string',
                  description: 'SQL query to execute',
                },
              },
              required: ['sql'],
            },
          },
          {
            name: 'list_tables',
            description: 'List all tables in the current database',
            inputSchema: {
              type: 'object',
              properties: {},
            },
          },
          {
            name: 'describe_table',
            description: 'Get schema information for a specific table',
            inputSchema: {
              type: 'object',
              properties: {
                table_name: {
                  type: 'string',
                  description: 'Name of the table to describe',
                },
              },
              required: ['table_name'],
            },
          },
          {
            name: 'add_database',
            description: 'Add a new database connection dynamically',
            inputSchema: {
              type: 'object',
              properties: {
                name: {
                  type: 'string',
                  description: 'Unique name for the database (optional - will be extracted from URL if not provided)',
                },
                url: {
                  type: 'string',
                  description: 'PostgreSQL connection URL (e.g., postgresql://user:pass@host:port/db)',
                },
                description: {
                  type: 'string',
                  description: 'Human-readable description of the database',
                },
              },
              required: ['url'],
            },
          },
          {
            name: 'add_to_project_config',
            description: 'Add a database to the current project\'s .cursor/database.json file',
            inputSchema: {
              type: 'object',
              properties: {
                database_name: {
                  type: 'string',
                  description: 'Name of the database to add to project config',
                },
                set_as_primary: {
                  type: 'boolean',
                  description: 'Whether to set this database as the primary database for the project',
                },
              },
              required: ['database_name'],
            },
          },
          {
            name: 'get_workspace_info',
            description: 'Get information about the current workspace and .cursor configuration',
            inputSchema: {
              type: 'object',
              properties: {},
            },
          },
        ],
      };
    });

    // Handle tool calls
    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;

      try {
        switch (name) {
          case 'list_databases':
            return await this.listDatabases();
          
          case 'switch_database':
            return await this.switchDatabase(args.database_name, args.workspace_path);
          
          case 'get_current_database':
            return await this.getCurrentDatabase();
          
          case 'query_database':
            return await this.queryDatabase(args.sql);
          
          case 'list_tables':
            return await this.listTables();
          
          case 'describe_table':
            return await this.describeTable(args.table_name);
          
          case 'add_database':
            return await this.addDatabase(args.name, args.url, args.description);
          
          case 'add_to_project_config':
            return await this.addToProjectConfig(args.database_name, args.set_as_primary);
          
          case 'get_workspace_info':
            return await this.getWorkspaceInfo();
          
          default:
            throw new Error(`Unknown tool: ${name}`);
        }
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `Error: ${error.message}`,
            },
          ],
        };
      }
    });
  }

  async listDatabases() {
    const dbList = databases.databases.map(db => ({
      name: db.name,
      type: db.type,
      description: db.description || 'No description',
      is_current: db.name === this.currentDatabase?.name
    }));

    return {
      content: [
        {
          type: 'text',
          text: `Available databases:\n${dbList.map(db => 
            `- ${db.name} (${db.type})${db.is_current ? ' [CURRENT]' : ''} - ${db.description}`
          ).join('\n')}`,
        },
      ],
    };
  }

  async switchDatabase(databaseName, workspacePath = null) {
    let db = databases.databases.find(d => d.name === databaseName);
    
    // If database not found and no name provided, try auto-detection
    if (!db && !databaseName) {
      const detectedDb = await this.autoDetectDatabase(workspacePath);
      if (detectedDb) {
        db = detectedDb;
        databaseName = db.name;
      }
    }
    
    if (!db) {
      const availableDbs = databases.databases.map(d => d.name).join(', ');
      let errorMsg = `Database '${databaseName || 'auto-detected'}' not found. Available databases: ${availableDbs}`;
      
      // Add suggestion for workspace detection
      if (!databaseName) {
        errorMsg += '\n\nTip: Create a .cursor/database.json file in your workspace to auto-detect project databases.';
      }
      
      throw new Error(errorMsg);
    }

    if (db.type !== 'postgresql') {
      throw new Error(`Database type '${db.type}' is not supported. Only PostgreSQL is currently supported.`);
    }

    // Close existing connection if any
    if (this.currentDatabase && this.connections.has(this.currentDatabase.name)) {
      const conn = this.connections.get(this.currentDatabase.name);
      await conn.end();
      this.connections.delete(this.currentDatabase.name);
    }

    // Create new connection
    const client = new Client({
      connectionString: db.url,
    });

    try {
      await client.connect();
      this.connections.set(db.name, client);
      this.currentDatabase = db;
      
      return {
        content: [
          {
            type: 'text',
            text: `Successfully switched to database: ${db.name} (${db.type})\nDescription: ${db.description || 'No description'}`,
          },
        ],
      };
    } catch (error) {
      throw new Error(`Failed to connect to database '${db.name}': ${error.message}`);
    }
  }

  async getCurrentDatabase() {
    if (!this.currentDatabase) {
      return {
        content: [
          {
            type: 'text',
            text: 'No database is currently selected. Use switch_database to select a database.',
          },
        ],
      };
    }

    return {
      content: [
        {
          type: 'text',
          text: `Current database: ${this.currentDatabase.name} (${this.currentDatabase.type})\nDescription: ${this.currentDatabase.description || 'No description'}`,
        },
      ],
    };
  }

  async queryDatabase(sql) {
    if (!this.currentDatabase) {
      throw new Error('No database selected. Use switch_database to select a database first.');
    }

    const client = this.connections.get(this.currentDatabase.name);
    if (!client) {
      throw new Error('Database connection not found. Please switch to the database again.');
    }

    try {
      const result = await client.query(sql);
      
      let output = `Query executed successfully on ${this.currentDatabase.name}:\n\n`;
      
      if (result.rows.length === 0) {
        output += 'No rows returned.';
      } else {
        output += `Rows returned: ${result.rows.length}\n\n`;
        
        // Format the results as a table
        const columns = Object.keys(result.rows[0]);
        const maxWidths = columns.map(col => Math.max(col.length, ...result.rows.map(row => String(row[col] || '').length)));
        
        // Header
        const header = columns.map((col, i) => col.padEnd(maxWidths[i])).join(' | ');
        output += header + '\n';
        output += columns.map((_, i) => '-'.repeat(maxWidths[i])).join('-|-') + '\n';
        
        // Rows
        result.rows.forEach(row => {
          const rowStr = columns.map((col, i) => String(row[col] || '').padEnd(maxWidths[i])).join(' | ');
          output += rowStr + '\n';
        });
      }

      return {
        content: [
          {
            type: 'text',
            text: output,
          },
        ],
      };
    } catch (error) {
      throw new Error(`Query failed: ${error.message}`);
    }
  }

  async listTables() {
    if (!this.currentDatabase) {
      throw new Error('No database selected. Use switch_database to select a database first.');
    }

    const sql = `
      SELECT table_name, table_schema 
      FROM information_schema.tables 
      WHERE table_schema = 'public' 
      ORDER BY table_name;
    `;

    const client = this.connections.get(this.currentDatabase.name);
    if (!client) {
      throw new Error('Database connection not found. Please switch to the database again.');
    }

    try {
      const result = await client.query(sql);
      
      let output = `Tables in ${this.currentDatabase.name} database:\n\n`;
      
      if (result.rows.length === 0) {
        output += 'No tables found.';
      } else {
        output += `Found ${result.rows.length} tables:\n\n`;
        
        result.rows.forEach((row, index) => {
          output += `${index + 1}. ${row.table_name}\n`;
        });
      }

      return {
        content: [
          {
            type: 'text',
            text: output,
          },
        ],
      };
    } catch (error) {
      throw new Error(`Failed to list tables: ${error.message}`);
    }
  }

  async describeTable(tableName) {
    if (!this.currentDatabase) {
      throw new Error('No database selected. Use switch_database to select a database first.');
    }

    const sql = `
      SELECT 
        column_name,
        data_type,
        is_nullable,
        column_default
      FROM information_schema.columns 
      WHERE table_name = $1 AND table_schema = 'public'
      ORDER BY ordinal_position;
    `;

    const client = this.connections.get(this.currentDatabase.name);
    if (!client) {
      throw new Error('Database connection not found. Please switch to the database again.');
    }

    try {
      const result = await client.query(sql, [tableName]);
      
      if (result.rows.length === 0) {
        return {
          content: [
            {
              type: 'text',
              text: `Table '${tableName}' not found in database '${this.currentDatabase.name}'.`,
            },
          ],
        };
      }

      let output = `Table: ${tableName}\nDatabase: ${this.currentDatabase.name}\n\n`;
      output += 'Columns:\n';
      output += 'Name'.padEnd(20) + 'Type'.padEnd(15) + 'Nullable'.padEnd(10) + 'Default\n';
      output += '-'.repeat(60) + '\n';
      
      result.rows.forEach(row => {
        output += String(row.column_name).padEnd(20) + 
                 String(row.data_type).padEnd(15) + 
                 String(row.is_nullable).padEnd(10) + 
                 String(row.column_default || 'NULL') + '\n';
      });

      return {
        content: [
          {
            type: 'text',
            text: output,
          },
        ],
      };
    } catch (error) {
      throw new Error(`Failed to describe table '${tableName}': ${error.message}`);
    }
  }

  async addDatabase(name, url, description = '') {
    // Validate the connection URL format
    if (!url.startsWith('postgresql://')) {
      throw new Error('Invalid PostgreSQL URL. Must start with "postgresql://"');
    }

    // Extract database name from URL if not provided
    if (!name) {
      try {
        const urlObj = new URL(url);
        const pathParts = urlObj.pathname.split('/').filter(part => part.length > 0);
        if (pathParts.length === 0) {
          throw new Error('Could not extract database name from URL. Please provide a name parameter.');
        }
        name = pathParts[pathParts.length - 1]; // Get the last part (database name)
      } catch (error) {
        throw new Error('Invalid URL format. Please provide a valid PostgreSQL URL or specify a name parameter.');
      }
    }

    // Check if database name already exists
    const existingDb = databases.databases.find(db => db.name === name);
    if (existingDb) {
      throw new Error(`Database '${name}' already exists. Please choose a different name.`);
    }

    // Test the connection before adding
    const testClient = new Client({ connectionString: url });
    
    try {
      await testClient.connect();
      await testClient.query('SELECT 1'); // Simple test query
      await testClient.end();
    } catch (error) {
      throw new Error(`Failed to connect to database: ${error.message}`);
    }

    // Add the new database to the configuration
    const newDatabase = {
      name: name,
      type: 'postgresql',
      url: url,
      description: description || `Database added via MCP: ${name}`
    };

    databases.databases.push(newDatabase);

    // Write the updated configuration back to file
    try {
      fs.writeFileSync(configPath, JSON.stringify(databases, null, 2));
    } catch (error) {
      throw new Error(`Failed to save database configuration: ${error.message}`);
    }

    // Check if we're in a workspace with .cursor directory
    const workspacePath = await this.findWorkspaceRoot();
    const cursorConfigPath = path.join(workspacePath, '.cursor', 'database.json');
    const hasCursorConfig = fs.existsSync(cursorConfigPath);
    
    let responseText = `✅ Successfully added database: ${name}\nDescription: ${newDatabase.description}\n\nYou can now switch to this database using:\nswitch_database database_name="${name}"`;
    
    if (hasCursorConfig) {
      responseText += `\n\n💡 **Project Integration Available**\nI noticed you have a .cursor/database.json file in this workspace. Would you like me to add this database to your project configuration? This would enable:\n- Auto-switching to this database when opening this project\n- Sharing the database config with your team\n- Version control integration\n\nTo add it to your project config, just let me know!`;
    } else {
      responseText += `\n\n💡 **Project Integration Suggestion**\nTo make this database automatically available when working on this project, you could create a .cursor/database.json file. This would enable auto-switching and team sharing.\n\n🔍 **Check Workspace Status**\nUse \`get_workspace_info\` to see your current workspace configuration and get detailed setup instructions.`;
    }

    return {
      content: [
        {
          type: 'text',
          text: responseText,
        },
      ],
    };
  }

  async addToProjectConfig(databaseName, setAsPrimary = false) {
    // Find the database in our current configuration
    const db = databases.databases.find(d => d.name === databaseName);
    if (!db) {
      throw new Error(`Database '${databaseName}' not found. Available databases: ${databases.databases.map(d => d.name).join(', ')}`);
    }

    const workspacePath = await this.findWorkspaceRoot();
    const cursorDir = path.join(workspacePath, '.cursor');
    const configPath = path.join(cursorDir, 'database.json');

    // Create .cursor directory if it doesn't exist
    if (!fs.existsSync(cursorDir)) {
      fs.mkdirSync(cursorDir, { recursive: true });
    }

    let config = {};
    
    // Load existing config if it exists
    if (fs.existsSync(configPath)) {
      try {
        config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      } catch (error) {
        throw new Error(`Failed to read existing .cursor/database.json: ${error.message}`);
      }
    }

    // Initialize databases array if it doesn't exist
    if (!config.databases) {
      config.databases = [];
    }

    // Check if database already exists in project config
    const existingDbIndex = config.databases.findIndex(d => d.name === databaseName);
    if (existingDbIndex >= 0) {
      // Update existing database
      config.databases[existingDbIndex] = db;
    } else {
      // Add new database
      config.databases.push(db);
    }

    // Set as primary if requested
    if (setAsPrimary) {
      config.primary_database = databaseName;
    }

    // Write the updated configuration
    try {
      fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
    } catch (error) {
      throw new Error(`Failed to write .cursor/database.json: ${error.message}`);
    }

    let responseText = `✅ Successfully added database '${databaseName}' to project configuration`;
    
    if (setAsPrimary) {
      responseText += ` and set as primary database`;
    }
    
    responseText += `\n\n📁 Configuration saved to: ${configPath}`;
    responseText += `\n\n🎯 **Benefits:**`;
    responseText += `\n- Auto-switches to this database when opening this project`;
    responseText += `\n- Team members will automatically get this database config`;
    responseText += `\n- Version controlled with your project`;

    return {
      content: [
        {
          type: 'text',
          text: responseText,
        },
      ],
    };
  }

  async findWorkspaceRoot(startPath = null) {
    // Use the provided path, or try to detect the actual workspace
    let currentPath = startPath;
    
    if (!currentPath) {
      // Try to get the actual workspace directory from environment
      // Check for IDE-specific environment variables first
      currentPath = process.env.CURSOR_WORKSPACE || 
                   process.env.VSCODE_WORKSPACE || 
                   process.env.WORKSPACE_PATH ||
                   process.env.PWD || 
                   process.cwd();
    }
    
    // Normalize the path and resolve it
    currentPath = path.resolve(currentPath);
    
    // Debug: Log workspace detection info
    console.error(`[DEBUG] Workspace detection - startPath: ${startPath}`);
    console.error(`[DEBUG] Environment variables:`);
    console.error(`  CURSOR_WORKSPACE: ${process.env.CURSOR_WORKSPACE || 'not set'}`);
    console.error(`  VSCODE_WORKSPACE: ${process.env.VSCODE_WORKSPACE || 'not set'}`);
    console.error(`  WORKSPACE_PATH: ${process.env.WORKSPACE_PATH || 'not set'}`);
    console.error(`  PWD: ${process.env.PWD || 'not set'}`);
    console.error(`  cwd(): ${process.cwd()}`);
    console.error(`[DEBUG] Resolved currentPath: ${currentPath}`);
    
    // Debug: Show available databases
    console.error(`[DEBUG] Available databases in databases.json:`);
    databases.databases.forEach((db, index) => {
      console.error(`  ${index + 1}. ${db.name} - ${db.description || 'No description'}`);
    });
    
    // Check if the workspace directory has a project-specific .cursor folder
    const workspaceCursorPath = path.join(currentPath, '.cursor');
    
    if (fs.existsSync(workspaceCursorPath) && fs.statSync(workspaceCursorPath).isDirectory()) {
      // Check if this looks like a project-specific .cursor directory
      // (has database.json or other project files, not just IDE config)
      const hasProjectConfig = fs.existsSync(path.join(workspaceCursorPath, 'database.json')) ||
                              fs.existsSync(path.join(workspaceCursorPath, 'settings.json')) ||
                              fs.existsSync(path.join(workspaceCursorPath, 'tasks.json'));
      
      if (hasProjectConfig) {
        return currentPath;
      }
    }

    // Always return the workspace directory - never go outside the workspace
    return currentPath;
  }

  async getWorkspaceInfo() {
    const serverStartPath = process.cwd();
    const actualWorkspacePath = process.env.PWD || serverStartPath;
    const workspaceRoot = await this.findWorkspaceRoot();
    const cursorConfigPath = path.join(workspaceRoot, '.cursor', 'database.json');
    const hasCursorConfig = fs.existsSync(cursorConfigPath);
    
    let info = `📁 **Workspace Information**\n\n`;
    info += `**Server start directory:** ${serverStartPath}\n`;
    info += `**Actual workspace directory:** ${actualWorkspacePath}\n`;
    info += `**Detected workspace root:** ${workspaceRoot}\n`;
    info += `**Workspace root found:** ${workspaceRoot !== actualWorkspacePath ? 'Yes (walked up directory tree)' : 'No (using workspace directory)'}\n`;
    info += `**Has .cursor directory:** ${fs.existsSync(path.join(workspaceRoot, '.cursor')) ? 'Yes' : 'No'}\n`;
    info += `**Has .cursor/database.json:** ${hasCursorConfig ? 'Yes' : 'No'}\n`;
    
    if (hasCursorConfig) {
      try {
        const config = JSON.parse(fs.readFileSync(cursorConfigPath, 'utf8'));
        info += `\n**Project Configuration:**\n`;
        info += `- Primary database: ${config.primary_database || 'Not set'}\n`;
        info += `- Configured databases: ${config.databases ? config.databases.length : 0}\n`;
        
        if (config.databases && config.databases.length > 0) {
          info += `\n**Project Databases:**\n`;
          config.databases.forEach((db, index) => {
            info += `${index + 1}. ${db.name} - ${db.description || 'No description'}\n`;
          });
        }
      } catch (error) {
        info += `\n**Error reading config:** ${error.message}\n`;
      }
    } else {
      info += `\n💡 **To enable project-based database management:**\n`;
      info += `Create a .cursor/database.json file in your workspace root (${workspaceRoot})\n`;
      info += `This will enable auto-switching and team sharing of database configurations.\n\n`;
      
      info += `📋 **Setup Instructions:**\n`;
      info += `1. Create .cursor directory: mkdir -p "${workspaceRoot}/.cursor"\n`;
      info += `2. Create database config: touch "${workspaceRoot}/.cursor/database.json"\n`;
      info += `3. Add your database configuration:\n`;
      info += `   {\n`;
      info += `     "primary_database": "your_db_name",\n`;
      info += `     "databases": [\n`;
      info += `       {\n`;
      info += `         "name": "your_db_name",\n`;
      info += `         "type": "postgresql",\n`;
      info += `         "url": "postgresql://user:pass@host:port/db",\n`;
      info += `         "description": "Your database description"\n`;
      info += `       }\n`;
      info += `     ]\n`;
      info += `   }\n\n`;
      
      info += `🚀 **Alternative: Use MCP Tools**\n`;
      info += `You can also add databases dynamically using:\n`;
      info += `- add_database url="postgresql://user:pass@host:port/db"\n`;
      info += `- add_to_project_config database_name="your_db_name"\n`;
    }
    
    return {
      content: [
        {
          type: 'text',
          text: info,
        },
      ],
    };
  }

  async autoDetectDatabase(workspacePath = null) {
    console.error('🔍 autoDetectDatabase called with workspacePath:', workspacePath);
    
    // Find the workspace root by looking for .cursor directory
    const searchPath = await this.findWorkspaceRoot(workspacePath);
    console.error(`🔍 autoDetectDatabase searchPath: ${searchPath}`);
    
    try {
      // Look for .cursor/database.json in the workspace
      const configPath = path.join(searchPath, '.cursor', 'database.json');
      console.error(`🔍 Looking for config file: ${configPath}`);
      console.error(`🔍 Config file exists: ${fs.existsSync(configPath)}`);
      
      if (!fs.existsSync(configPath)) {
        console.error('❌ No .cursor/database.json file found');
        return null;
      }
      
      const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      console.error(`📊 Config file contents: ${JSON.stringify(config, null, 2)}`);
      
      // Check if there's a primary database specified
      if (config.primary_database) {
        console.error(`🔍 Looking for primary database: ${config.primary_database}`);
        const primaryDb = databases.databases.find(db => db.name === config.primary_database);
        console.error(`🔍 Primary database found: ${primaryDb ? 'YES' : 'NO'}`);
        if (primaryDb) {
          console.error(`✅ Returning primary database: ${primaryDb.name}`);
          return primaryDb;
        }
      }
      
      // If no primary database, check if there are databases defined in the config
      if (config.databases && config.databases.length > 0) {
        // Add any new databases from the config
        for (const dbConfig of config.databases) {
          const existingDb = databases.databases.find(db => db.name === dbConfig.name);
          if (!existingDb) {
            // Add the new database
            databases.databases.push(dbConfig);
          }
        }
        
        // Return the first database from the config
        return databases.databases.find(db => db.name === config.databases[0].name);
      }
      
      return null;
    } catch (error) {
      console.error('Error auto-detecting database:', error.message);
      return null;
    }
  }

  async run() {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    console.error('🚀 Multi-Database MCP Server running...');
    console.error(`📁 Server process working directory: ${process.cwd()}`);
    console.error(`🌍 Server process PWD: ${process.env.PWD || 'not set'}`);
    console.error(`🆔 Server process PID: ${process.pid}`);
    
    // Set up proper cleanup handlers
    this.setupCleanupHandlers();
    
    // Auto-detect and switch to workspace database on startup
    try {
      console.error('🔍 Starting workspace detection...');
      const workspaceRoot = await this.findWorkspaceRoot();
      console.error(`✅ Workspace root detected: ${workspaceRoot}`);
      
      console.error('🔍 Starting database auto-detection...');
      const detectedDb = await this.autoDetectDatabase();
      if (detectedDb) {
        console.error(`✅ Auto-detected workspace database: ${detectedDb.name}`);
        console.error(`📊 Database details: ${JSON.stringify(detectedDb, null, 2)}`);
        
        // Actually switch to the detected database
        try {
          console.error(`🔄 Attempting to switch to database: ${detectedDb.name}`);
          await this.switchDatabase(detectedDb.name);
          console.error(`✅ Auto-switched to database: ${detectedDb.name}`);
        } catch (switchError) {
          console.error(`❌ Failed to auto-switch to ${detectedDb.name}:`, switchError.message);
        }
      } else {
        console.error('❌ No workspace database configuration found');
      }
    } catch (error) {
      console.error('❌ Auto-detection on startup failed:', error.message);
      console.error('📊 Error details:', error.stack);
    }
  }

  setupCleanupHandlers() {
    console.error('🧹 Setting up cleanup handlers...');
    
    // Handle process termination signals
    const cleanup = async (signal) => {
      console.error(`🛑 Received ${signal}, cleaning up...`);
      await this.cleanup();
      process.exit(0);
    };

    // Handle different termination signals
    process.on('SIGINT', () => cleanup('SIGINT'));   // Ctrl+C
    process.on('SIGTERM', () => cleanup('SIGTERM')); // Termination request
    process.on('SIGHUP', () => cleanup('SIGHUP'));   // Hangup
    process.on('SIGQUIT', () => cleanup('SIGQUIT')); // Quit
    
    // Handle uncaught exceptions
    process.on('uncaughtException', async (error) => {
      console.error('💥 Uncaught exception:', error);
      await this.cleanup();
      process.exit(1);
    });

    // Handle unhandled promise rejections
    process.on('unhandledRejection', async (reason, promise) => {
      console.error('💥 Unhandled promise rejection:', reason);
      await this.cleanup();
      process.exit(1);
    });

    // Handle when parent process exits (Cursor closes)
    process.on('disconnect', async () => {
      console.error('🔌 Parent process disconnected, cleaning up...');
      await this.cleanup();
      process.exit(0);
    });

    console.error('✅ Cleanup handlers registered');
  }

  async cleanup() {
    console.error('🧹 Starting cleanup process...');
    
    // Close all database connections
    for (const [name, client] of this.connections) {
      try {
        await client.end();
        console.error(`✅ Closed connection to ${name}`);
      } catch (error) {
        console.error(`❌ Error closing connection to ${name}:`, error.message);
      }
    }
    this.connections.clear();
    
    // Clear current database
    this.currentDatabase = null;
    
    console.error('✅ Cleanup completed');
  }
}

// Handle graceful shutdown
const server = new MultiDatabaseMCPServer();

process.on('SIGINT', async () => {
  console.error('Shutting down...');
  await server.cleanup();
  process.exit(0);
});

process.on('SIGTERM', async () => {
  console.error('Shutting down...');
  await server.cleanup();
  process.exit(0);
});

// Start the server
server.run().catch(console.error);

