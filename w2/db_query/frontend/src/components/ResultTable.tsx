/** Query result table component with pagination and export actions. */

import React, { useState } from "react";
import { Table, Tag, Button, Space, Dropdown, message } from "antd";
import {
  DownloadOutlined,
  FileTextOutlined,
  FileCodeOutlined,
} from "@ant-design/icons";
import { QueryResult, ExportFormat } from "../types/query";
import { downloadQueryExport } from "../services/exportApi";

interface ResultTableProps {
  result: QueryResult | null;
  loading?: boolean;
  databaseName?: string;
}

export const ResultTable: React.FC<ResultTableProps> = ({
  result,
  loading = false,
  databaseName,
}) => {
  const [pagination, setPagination] = useState({
    current: 1,
    pageSize: 50,
  });
  const [exporting, setExporting] = useState<ExportFormat | null>(null);

  if (!result) {
    return null;
  }

  const columns = result.columns.map((col) => ({
    title: col.name,
    dataIndex: col.name,
    key: col.name,
    render: (value: any) => {
      if (value === null || value === undefined) {
        return <Tag color="default">NULL</Tag>;
      }
      if (typeof value === "boolean") {
        return value ? "✓" : "✗";
      }
      if (value instanceof Date) {
        return value.toLocaleString();
      }
      return String(value);
    },
  }));

  const handleTableChange = (newPagination: any) => {
    setPagination({
      current: newPagination.current,
      pageSize: newPagination.pageSize,
    });
  };

  const handleExport = async (format: ExportFormat) => {
    if (!databaseName) {
      message.error("缺少数据库名称，无法导出。");
      return;
    }
    setExporting(format);
    try {
      await downloadQueryExport({
        databaseName,
        sql: result.sql,
        format,
        // Use the already-fetched result (fast path - no re-execution).
        rows: result.rows,
        columns: result.columns,
      });
      message.success(`已成功导出为 ${format.toUpperCase()} 文件。`);
    } catch (err: any) {
      const errorMsg =
        err?.response?.data?.detail || err?.message || "导出失败，请重试。";
      // The backend returns a Blob on success; on error it's also a Blob in
      // axios's default responseType, so try to extract text if possible.
      message.error(
        typeof errorMsg === "string" ? errorMsg : "导出失败，请重试。"
      );
    } finally {
      setExporting(null);
    }
  };

  const exportMenu = {
    items: [
      {
        key: "csv",
        icon: <FileTextOutlined />,
        label: "导出为 CSV",
        onClick: () => handleExport("csv"),
      },
      {
        key: "json",
        icon: <FileCodeOutlined />,
        label: "导出为 JSON",
        onClick: () => handleExport("json"),
      },
    ],
  };

  return (
    <div>
      <div
        style={{
          marginBottom: 16,
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
        }}
      >
        <Space>
          <Tag color="blue">Rows: {result.rowCount}</Tag>
          <Tag color="green">Execution Time: {result.executionTimeMs}ms</Tag>
        </Space>
        <Dropdown menu={exportMenu} placement="bottomRight">
          <Button
            icon={<DownloadOutlined />}
            loading={!!exporting}
            disabled={!databaseName}
          >
            导出结果
          </Button>
        </Dropdown>
      </div>
      <Table
        columns={columns}
        dataSource={result.rows.map((row, index) => ({
          ...row,
          key: index,
        }))}
        loading={loading}
        pagination={{
          current: pagination.current,
          pageSize: pagination.pageSize,
          total: result.rowCount,
          showSizeChanger: true,
          showTotal: (total) => `Total ${total} rows`,
          pageSizeOptions: ["10", "50", "100", "500"],
        }}
        onChange={handleTableChange}
        scroll={{ x: "max-content" }}
      />
    </div>
  );
};
